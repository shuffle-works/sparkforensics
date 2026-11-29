import { presentationOf } from './finding-presentation.ts';
import { NO_CONF_CHANGE_APPLIES, noConfChangeApplies } from './detectors/presentation-shared.ts';
import { pathBasename } from './text-format.ts';
import type { SlowHostMultiDimEvidence } from './finding-types.ts';
import type { Finding } from './types.ts';

/** A generic, type-level recommendation sentence for a finding: the shape of the fix, with no
 * instance data (numbers, stage ids, host names, file counts, config values), from its type's
 * FINDING_PRESENTATION row.
 *
 * Used for a multi-finding group's muted description line (TypeGroupRow in FixTheseFirst.tsx),
 * where the highest-impact member's own `recommendation` (real numbers, one stage) would
 * misrepresent a summed-impact trailing stat covering every member. A finding remediation validation
 * left with no remediation gets the line saying no config change applies, and one whose remediation
 * moved a property to another (`replacedBy`) gets that removal's reason after its line. Undefined where the row has no
 * sentence for the finding; the caller shows no muted line rather than guess. */
export function coreFindingGenericRecommendation(finding: Finding): string | undefined {
  if (noConfChangeApplies(finding)) return NO_CONF_CHANGE_APPLIES;
  const line = presentationOf(finding.type)?.genericRecommendation(finding);
  const replaced = (finding.removedRemediation ?? []).filter((r) => r.replacedBy != null).map((r) => r.reason);
  return line != null && replaced.length > 0 ? [line, ...replaced].join(' ') : line;
}

/** What a duplicatePlanSubtree finding measured, for the detector's recommendation and the
 * Redundant Plan Subtree row, which shows it beside the fix its card states once. */
export function duplicateSubtreeDetail(f: { subtreeSize: number; rootName: string; value?: number; sampleRelation: string | null }): string {
  const touching = f.sampleRelation ? ` (touching ${f.sampleRelation})` : '';
  return `A ${f.subtreeSize}-node subtree rooted at ${pathBasename(f.rootName)} repeats ${f.value}x in this plan${touching}`;
}

/** Why the repeats may not be one computation, with a leading space; '' when they match. */
export function duplicateSubtreeNote(f: { occurrencesIdentical: boolean; readsDifferentVersions?: boolean }): string {
  if (f.readsDifferentVersions) return ' They read different versions of the same Delta table, and a cache holds one version, so it cannot serve both reads.';
  return f.occurrencesIdentical ? '' : ' Their filters, columns or scanned tables differ, so the repeats may compute different data.';
}

/** Reader-facing names for slowHost's per-executor dimensions, for the detector's recommendation
 * and the Slow Executor Host row. */
export const SLOW_HOST_DIMENSION_LABEL: Record<SlowHostMultiDimEvidence['dimension'], string> = {
  taskTime: 'task time',
  inputBytes: 'input read',
  shuffleBytes: 'shuffle read and write',
  storageMemory: 'storage memory',
};

/** ' per task' for the byte dimensions slowHost compares as bytes per task, '' for the rest. */
export const SLOW_HOST_DIMENSION_PER_TASK: Record<SlowHostMultiDimEvidence['dimension'], string> = {
  taskTime: '',
  inputBytes: ' per task',
  shuffleBytes: ' per task',
  storageMemory: '',
};
