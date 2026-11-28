// The last check on the remediations a run's findings carry, run once every detector has: drop a
// property that cannot take effect on the run, and where two findings push one property in opposite
// directions keep the raise. Each change is written into the finding's recommendation, which every
// surface shows.
import type { ConfRemediation, Remediation } from './finding-types.ts';
import { effectiveSparkConf, releaseIntroducing } from './spark-conf.ts';
import type { Finding, SparkAppInfo } from './types.ts';

type RunApp = Pick<SparkAppInfo, 'config' | 'sparkVersion'> | null;

// `local-cluster[...]` runs separate executors, so only `local` and `local[...]` count.
const LOCAL_MASTER = /^local(\[.*\])?$/;

// A local run has one JVM: its executor runs inside the driver, dynamic allocation needs a cluster
// manager, and the speculation thread starts only outside local mode.
function ignoredInLocalMode(key: string): boolean {
  return key.startsWith('spark.dynamicAllocation.') || key.startsWith('spark.speculation')
    || key === 'spark.executor.instances' || key === 'spark.executor.memory' || key === 'spark.executor.memoryOverhead';
}

// Properties where lowering costs a stage time or fails it, so a raise wins over a lowering. The
// partition-size properties are left out: spill lowers the advisory size where partitionSizing
// raises it, and neither direction is the safe one.
const RAISE_WINS = new Set([
  'spark.executor.memory',
  'spark.dynamicAllocation.minExecutors',
  'spark.dynamicAllocation.maxExecutors',
]);

function confsOf(f: Finding): ConfRemediation[] {
  return (f.remediation ?? []).filter((r): r is ConfRemediation => r.kind === 'conf');
}

function withNotes(f: Finding, remediation: Remediation[], notes: string[]): Finding {
  return { ...f, recommendation: [f.recommendation, ...notes].filter(Boolean).join(' '), remediation };
}

/** Removes each conf remediation the run's Spark version or deployment mode makes a no-op. The
 * recommendation says which property was left out and why. A version the log did not record keeps
 * every property, since nothing shows it missing. */
export function dropIneffectiveRemediations(findings: Finding[], app: RunApp): Finding[] {
  const layers = { sparkVersion: app?.sparkVersion, properties: app?.config };
  const local = LOCAL_MASTER.test(effectiveSparkConf(layers, 'spark.master')?.value ?? '');
  const whyIneffective = (key: string): string | undefined => {
    const release = releaseIntroducing(app?.sparkVersion, key);
    if (release != null) return `does not exist before Spark ${release}`;
    return local && ignoredInLocalMode(key) ? 'has no effect in local mode' : undefined;
  };
  return findings.map((f) => {
    const notes = new Map<string, string>();
    for (const r of confsOf(f)) {
      const why = whyIneffective(r.key);
      if (why != null) notes.set(r.key, `${r.key} ${why}, so the remediation leaves it out.`);
    }
    if (notes.size === 0) return f;
    return withNotes(f, (f.remediation ?? []).filter((r) => r.kind !== 'conf' || !notes.has(r.key)), [...notes.values()]);
  });
}

/** Resolves a RAISE_WINS property that one finding raises and another lowers by keeping the raise. A finding loses the lowering,
 * with a note naming the stages that ask for more, when a stage-level finding on its own stage or
 * any finding for a run-level one raises the property; a stage-level finding left with no
 * remediation is dropped. A finding that raises the property itself is left alone. */
export function reconcileOpposingRemediations(findings: Finding[]): Finding[] {
  // Per raised property, the stages whose findings raise it (empty when only run-level findings do).
  const raisedOn = new Map<string, Set<number>>();
  for (const f of findings) {
    for (const r of confsOf(f)) {
      if (r.direction !== 'increase' || !RAISE_WINS.has(r.key)) continue;
      const stages = raisedOn.get(r.key) ?? new Set<number>();
      if (f.stageId != null) stages.add(f.stageId);
      raisedOn.set(r.key, stages);
    }
  }
  if (raisedOn.size === 0) return findings;
  const reconciled: Finding[] = [];
  for (const f of findings) {
    const own = confsOf(f);
    const stageId = f.stageId;
    // A stage-level finding conflicts only with a raise on its own stage; a run-level one with any.
    const lowered = own.filter((r) => r.direction === 'decrease'
      && (stageId == null ? raisedOn.has(r.key) : raisedOn.get(r.key)?.has(stageId))
      && !own.some((o) => o.key === r.key && o.direction === 'increase'));
    if (lowered.length === 0) { reconciled.push(f); continue; }
    const remaining = (f.remediation ?? []).filter((r) => !lowered.includes(r as ConfRemediation));
    if (stageId != null && remaining.length === 0) continue;
    const notes = [...new Set(lowered.map((r) => r.key))].map((key) => raiseNote(key, raisedOn.get(key) ?? new Set()));
    reconciled.push(withNotes(f, remaining, notes));
  }
  return reconciled;
}

function raiseNote(key: string, stages: Set<number>): string {
  if (stages.size === 0) return `Other findings ask for a higher ${key}, so confirm before lowering it.`;
  const ids = [...stages].sort((a, b) => a - b).join(', ');
  return `Stage${stages.size === 1 ? '' : 's'} ${ids} ask${stages.size === 1 ? 's' : ''} for a higher ${key}, so confirm before lowering it.`;
}
