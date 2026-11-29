// The cost and performance intents: which estimate ranks a run's findings and fixes, and which
// fixes move the other metric the wrong way. Every figure is one a detector already estimated.
import { formatDuration, MS_PER_CORE_HOUR } from './units.ts';
import type { ImpactEstimate, Remediation } from './types.ts';

export const INTENTS = ['cost', 'performance'] as const;
export type Intent = (typeof INTENTS)[number];

/** What a finding's fix recovers on the intent's axis: wall-clock time (performance) or core time
 * (cost). The units differ, so the figure always names its own. */
export interface IntentSavings {
  unit: 'wallClockMs' | 'coreMs';
  value: number;
}

/** A fix that moves the other metric the wrong way. The size of the move is not estimated, except
 * a capacity cut whose finding has a modeled time cost (rightSizing). */
export interface IntentGuard {
  key: string;
  reason: string;
}

export interface IntentNote {
  /** Null when the finding's estimate has no figure on the intent's axis. */
  savings: IntentSavings | null;
  /** rightSizing only: how much longer the model says the stages take at the suggested size.
   * Absent where no estimate of the time cost exists. */
  timeCostMs?: number;
  guards: IntentGuard[];
}

// Properties that set how much capacity a run holds (Spark configuration reference). Raising one
// holds more capacity, so the run costs more and may finish sooner; lowering holds less.
const CAPACITY_KEYS: ReadonlySet<string> = new Set([
  'spark.executor.memory',
  'spark.executor.memoryOverhead',
  'spark.executor.cores',
  'spark.executor.instances',
  'spark.dynamicAllocation.minExecutors',
  'spark.dynamicAllocation.maxExecutors',
  'spark.dynamicAllocation.initialExecutors',
  'spark.dynamicAllocation.executorIdleTimeout',
]);

export function isIntent(value: string): value is Intent {
  return (INTENTS as readonly string[]).includes(value);
}

export function intentSavings(estimate: ImpactEstimate | undefined, intent: Intent): IntentSavings | null {
  if (!estimate) return null;
  if (intent === 'performance') {
    return estimate.wallClock ? { unit: 'wallClockMs', value: estimate.wallClock.high } : null;
  }
  const { rawWaste } = estimate;
  const rawCoreMs = rawWaste?.unit === 'coreMs' ? rawWaste.value
    : rawWaste?.unit === 'coreHours' ? rawWaste.value * MS_PER_CORE_HOUR : null;
  const value = estimate.coreTimeMs?.high ?? estimate.idleCoreTimeMs?.high ?? rawCoreMs;
  return value == null ? null : { unit: 'coreMs', value };
}

/** `timeCostMs` is the finding's modeled time cost, when it has one: it sizes a capacity cut, and a
 * cut it puts at no time cost is not guarded. */
export function intentGuards(remediation: readonly Remediation[], intent: Intent, timeCostMs?: number): IntentGuard[] {
  const wrongWay = intent === 'cost' ? 'increase' : 'decrease';
  return remediation.flatMap((r) => {
    if (r.kind !== 'conf' || r.direction !== wrongWay || !CAPACITY_KEYS.has(r.key)) return [];
    if (intent === 'performance' && timeCostMs !== undefined && timeCostMs <= 0) return [];
    const reason = intent === 'cost'
      ? `Raising ${r.key} holds more capacity, so the run costs more. The size of the increase is not estimated.`
      : timeCostMs === undefined
        ? `Lowering ${r.key} holds less capacity, so the run may take longer. The size of the slowdown is not estimated.`
        : `Lowering ${r.key} holds less capacity. The scaling model puts the stages ${formatDuration(timeCostMs)} longer at the suggested size.`;
    return [{ key: r.key, reason }];
  });
}

/** How much longer the scaling model puts the stages at the right-sized core count. */
export function rightSizingTimeCostMs({ observedActiveMs, modeledActiveMs }: { observedActiveMs: number; modeledActiveMs: number }): number {
  return modeledActiveMs - observedActiveMs;
}

/** Items with a figure first, largest first; the rest keep their order. */
export function rankedByIntent<T>(items: readonly T[], figureOf: (item: T) => number | null): T[] {
  return [...items].sort((a, b) => {
    const fa = figureOf(a);
    const fb = figureOf(b);
    if (fa === null || fb === null) return fa === fb ? 0 : fa === null ? 1 : -1;
    return fb - fa;
  });
}
