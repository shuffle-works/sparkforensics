// The Spark properties a run's remediations name, as one patch. It collects what the detectors
// already computed (ConfRemediation entries with a value) and adds no tuning of its own.
import type { Finding } from './finding-types.ts';
import { isEligible, rankFindings } from './recommendation-rollup.ts';
import type { ConfigPatch, PatchConflict, PatchProperty } from './config-patch-format.ts';

/** Collects the conf remediations of the rollup-eligible findings, highest-ranked finding first.
 * A remediation without a suggested value goes to `withoutValue`. When two findings set one
 * property to different values, the higher-ranked finding's value stays and the conflict is listed. */
export function buildConfigPatch(findings: readonly Finding[]): ConfigPatch {
  const properties = new Map<string, PatchProperty>();
  const withoutValue = new Set<string>();
  const conflicts = new Map<string, PatchConflict>();
  for (const finding of rankFindings(findings.filter(isEligible))) {
    for (const remediation of finding.remediation ?? []) {
      if (remediation.kind !== 'conf') continue;
      if (remediation.suggested === null) {
        withoutValue.add(remediation.key);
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
    withoutValue: [...withoutValue].filter((key) => !properties.has(key)),
    conflicts: [...conflicts.values()],
  };
}
