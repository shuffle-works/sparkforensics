// The last check on the remediations a run's findings carry, run once every detector has: drop a
// property that cannot take effect on the run, and where two findings push one property in opposite
// directions keep the side that wins for it. Each removal is recorded in the finding's
// removedRemediation and written into its recommendation, which every surface shows.
import type { ConfRemediation, Remediation, RemovedRemediation } from './finding-types.ts';
import { recommendationParts } from './finding-names.ts';
import { effectiveSparkConf, releaseIntroducing } from './spark-conf.ts';
import type { Finding, SparkAppInfo } from './types.ts';

type RunApp = Pick<SparkAppInfo, 'config' | 'sparkVersion'> | null;

// `local-cluster[...]` runs separate executors, so only `local` and `local[...]` count.
const LOCAL_MASTER = /^local(\[.*\])?$/;

// A local run has one JVM: its executor runs inside the driver, dynamic allocation needs a cluster
// manager, and the speculation thread starts only outside local mode.
function ignoredInLocalMode(key: string): boolean {
  return key.startsWith('spark.dynamicAllocation.') || key.startsWith('spark.speculation')
    || key === 'spark.executor.instances' || key === 'spark.executor.memoryOverhead';
}

// In local mode the driver's heap is the executor's, so executor memory advice moves to the driver.
const EXECUTOR_MEMORY_KEY = 'spark.executor.memory';
const DRIVER_MEMORY_KEY = 'spark.driver.memory';
const DRIVER_MEMORY_NOTE = `${EXECUTOR_MEMORY_KEY} has no effect in local mode, where tasks run inside the driver JVM, so the remediation changes ${DRIVER_MEMORY_KEY} instead; set it at launch (--driver-memory), since the application's own conf is read after the driver JVM starts.`;

// The direction that wins where findings push a property both ways. Executor memory: lowering costs
// a stage time or fails it, so a raise wins. The executor cap: idle-capacity findings measured
// capacity the run never used, while autoscalingChurn's raise only guesses at wider bounds, so a
// lowering wins. The partition-size properties and the executor floor are left out: neither
// direction is the safe one.
const WINNING_DIRECTION: ReadonlyMap<string, 'increase' | 'decrease'> = new Map([
  [EXECUTOR_MEMORY_KEY, 'increase'],
  [DRIVER_MEMORY_KEY, 'increase'],
  ['spark.dynamicAllocation.maxExecutors', 'decrease'],
]);

function confsOf(f: Finding): ConfRemediation[] {
  return (f.remediation ?? []).filter((r): r is ConfRemediation => r.kind === 'conf');
}

function withRemoved(f: Finding, remediation: Remediation[], removed: RemovedRemediation[]): Finding {
  return {
    ...f,
    recommendation: [f.recommendation, ...removed.map((r) => r.reason)].filter(Boolean).join(' '),
    remediation,
    removedRemediation: [...(f.removedRemediation ?? []), ...removed],
  };
}

// A finding left with no remediation keeps its measurement, and its fix says no config change
// applies instead of naming the properties removed.
function withNothingLeft(f: Finding, removed: RemovedRemediation[], clauses: string[]): Finding {
  const { measured } = recommendationParts(f.recommendation ?? '');
  const fix = `no config change applies to this run, since ${clauses.join(' and ')}.`;
  return {
    ...f,
    recommendation: measured != null ? `${measured}: ${fix}` : `${fix[0].toUpperCase()}${fix.slice(1)}`,
    remediation: [],
    removedRemediation: [...(f.removedRemediation ?? []), ...removed],
  };
}

/** Removes each conf remediation the run's Spark version or deployment mode makes a no-op. The
 * recommendation says which property was left out and why, or, when nothing is left, that no
 * config change applies. A version the log did not record keeps every property, since nothing
 * shows it missing. In local mode an executor memory entry becomes the same change to driver
 * memory, recorded with `replacedBy`. */
export function dropIneffectiveRemediations(findings: Finding[], app: RunApp): Finding[] {
  const layers = { sparkVersion: app?.sparkVersion, properties: app?.config };
  const local = LOCAL_MASTER.test(effectiveSparkConf(layers, 'spark.master')?.value ?? '');
  const whyIneffective = (key: string): string | undefined => {
    const release = releaseIntroducing(app?.sparkVersion, key);
    if (release != null) return `does not exist before Spark ${release}`;
    return local && ignoredInLocalMode(key) ? 'has no effect in local mode' : undefined;
  };
  return findings.map((f) => {
    const clauses = new Map<string, string>();
    for (const r of confsOf(f)) {
      const why = whyIneffective(r.key);
      if (why != null) clauses.set(r.key, `${r.key} ${why}`);
    }
    const toDriver = local && confsOf(f).some((r) => r.key === EXECUTOR_MEMORY_KEY);
    if (clauses.size === 0 && !toDriver) return f;
    const remaining = (f.remediation ?? []).flatMap((r): Remediation[] => {
      if (r.kind !== 'conf') return [r];
      if (clauses.has(r.key)) return [];
      return r.key === EXECUTOR_MEMORY_KEY && toDriver ? [{ ...r, key: DRIVER_MEMORY_KEY }] : [r];
    });
    const removed: RemovedRemediation[] = [...clauses].map(([key, clause]) => ({ key, cause: 'ineffective' as const, reason: `${clause}, so the remediation leaves it out.` }));
    if (toDriver) removed.push({ key: EXECUTOR_MEMORY_KEY, cause: 'ineffective', reason: DRIVER_MEMORY_NOTE, replacedBy: DRIVER_MEMORY_KEY });
    return remaining.length === 0 ? withNothingLeft(f, removed, [...clauses.values()]) : withRemoved(f, remaining, removed);
  });
}

/** Resolves a WINNING_DIRECTION property that one finding raises and another lowers by keeping the
 * winning direction. A finding loses the other direction, with a note naming the stages that ask
 * for the winning one, when a stage-level finding on its own stage or any finding for a run-level
 * one pushes the winning way; a stage-level finding left with no remediation is dropped. A finding
 * that pushes the property both ways itself is left alone. */
export function reconcileOpposingRemediations(findings: Finding[]): Finding[] {
  // Per contested property, the stages whose findings push it the winning way (empty when only
  // run-level findings do).
  const wonOn = new Map<string, Set<number>>();
  for (const f of findings) {
    for (const r of confsOf(f)) {
      if (r.direction !== WINNING_DIRECTION.get(r.key)) continue;
      const stages = wonOn.get(r.key) ?? new Set<number>();
      if (f.stageId != null) stages.add(f.stageId);
      wonOn.set(r.key, stages);
    }
  }
  if (wonOn.size === 0) return findings;
  const reconciled: Finding[] = [];
  for (const f of findings) {
    const own = confsOf(f);
    const stageId = f.stageId;
    // A stage-level finding conflicts only with the winning side on its own stage; a run-level one with any.
    const losing = own.filter((r) => {
      const winning = WINNING_DIRECTION.get(r.key);
      return winning != null && r.direction !== 'set' && r.direction !== winning
        && (stageId == null ? wonOn.has(r.key) : wonOn.get(r.key)?.has(stageId))
        && !own.some((o) => o.key === r.key && o.direction === winning);
    });
    if (losing.length === 0) { reconciled.push(f); continue; }
    const remaining = (f.remediation ?? []).filter((r) => !losing.includes(r as ConfRemediation));
    if (stageId != null && remaining.length === 0) continue;
    const removed = [...new Set(losing.map((r) => r.key))].map((key) => ({ key, cause: 'conflict' as const, reason: conflictNote(key, wonOn.get(key) ?? new Set()) }));
    reconciled.push(withRemoved(f, remaining, removed));
  }
  return reconciled;
}

function conflictNote(key: string, stages: Set<number>): string {
  const [higher, change] = WINNING_DIRECTION.get(key) === 'increase' ? ['higher', 'lowering'] : ['lower', 'raising'];
  if (stages.size === 0) return `Other findings ask for a ${higher} ${key}, so confirm before ${change} it.`;
  const ids = [...stages].sort((a, b) => a - b).join(', ');
  return `Stage${stages.size === 1 ? '' : 's'} ${ids} ask${stages.size === 1 ? 's' : ''} for a ${higher} ${key}, so confirm before ${change} it.`;
}
