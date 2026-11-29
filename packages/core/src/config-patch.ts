// The Spark properties a run's remediations name, as one patch. It collects what the detectors
// already computed (ConfRemediation entries with a value) and adds no tuning of its own.
import type { Finding, Remediation } from './finding-types.ts';
import { isEligible, rankFindings } from './recommendation-rollup.ts';
import type { ConfigPatch, PatchChoice, PatchConflict, PatchOption, PatchProperty, UnvaluedProperty } from './config-patch-format.ts';

// A finding's alternative entries, one option per `alternative` number, in the order it offers them.
// Null when no option names a Spark property, since the patch has nothing to choose then.
function toChoice(findingType: string, stageId: number | null, entries: readonly Remediation[]): PatchChoice | null {
  const options = new Map<number, PatchOption>();
  for (const entry of entries) {
    if (entry.alternative == null) continue;
    const option = options.get(entry.alternative) ?? { properties: [], codeChanges: [] };
    if (entry.kind === 'conf') option.properties.push({ key: entry.key, value: entry.suggested === null ? null : String(entry.suggested), direction: entry.direction });
    else option.codeChanges.push(entry.hint);
    options.set(entry.alternative, option);
  }
  const ordered = [...options.entries()].sort(([a], [b]) => a - b).map(([, option]) => option);
  return ordered.some((option) => option.properties.length > 0) ? { findingType, stageId, options: ordered } : null;
}

/** Collects the conf remediations of the rollup-eligible findings, highest-ranked finding first.
 * A remediation without a suggested value goes to `withoutValue` with its direction. When two findings set one
 * property to different values, the higher-ranked finding's value stays and the conflict is listed.
 * A finding's alternatives go to `alternatives` as options, never merged into the patch. */
export function buildConfigPatch(findings: readonly Finding[]): ConfigPatch {
  const properties = new Map<string, PatchProperty>();
  // Keyed by direction and property, so two findings that move one property opposite ways both show.
  const withoutValue = new Map<string, UnvaluedProperty>();
  const conflicts = new Map<string, PatchConflict>();
  const alternatives = new Map<string, PatchChoice>();
  for (const finding of rankFindings(findings.filter(isEligible))) {
    const choice = toChoice(finding.type, finding.stageId ?? null, finding.remediation ?? []);
    // Two findings of one type on one stage that offer the same options are one choice.
    if (choice) alternatives.set(JSON.stringify(choice), choice);
    for (const remediation of finding.remediation ?? []) {
      if (remediation.kind !== 'conf' || remediation.alternative != null) continue;
      if (remediation.suggested === null) {
        withoutValue.set(`${remediation.direction} ${remediation.key}`, { key: remediation.key, direction: remediation.direction });
        continue;
      }
      const value = String(remediation.suggested);
      const kept = properties.get(remediation.key);
      if (!kept) properties.set(remediation.key, { key: remediation.key, value });
      else if (kept.value !== value) {
        const conflict = conflicts.get(remediation.key) ?? { key: remediation.key, kept: kept.value, dropped: [] };
        if (!conflict.dropped.includes(value)) conflict.dropped.push(value);
        conflicts.set(remediation.key, conflict);
      }
    }
  }
  return {
    properties: [...properties.values()],
    // A property another finding gives a value is not missing one.
    withoutValue: [...withoutValue.values()].filter(({ key }) => !properties.has(key)),
    conflicts: [...conflicts.values()],
    alternatives: [...alternatives.values()],
  };
}
