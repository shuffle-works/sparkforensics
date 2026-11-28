import { findingName } from './finding-names.ts';
import { presentationOf } from './finding-presentation.ts';
import type { Remediation, RemediationSurface } from './finding-types.ts';
import type { Finding } from './types.ts';

/** A short, imperative action label for a finding's row ("Reduce shuffle size"), from its type's
 * FINDING_PRESENTATION row. A (type, discriminant) combination the row doesn't recognize falls
 * back to the type's name, and an unknown type to its raw string. The dashboard, the run verdict
 * and the evidence report all call this one function, so a finding shows the same label on every
 * path. */
export function findingActionLabel(finding: Finding): string {
  return presentationOf(finding.type)?.actionLabel(finding) ?? findingName(finding.type);
}

const SURFACE_ORDER: readonly RemediationSurface[] = ['config', 'infra', 'data', 'code'];

/** The distinct surfaces a fix touches, in a fixed order; empty when it names no change. Every
 * surface that shows a fix reads this one function, so they list the same surfaces. */
export function remediationSurfaces(remediation: readonly Remediation[] | undefined): RemediationSurface[] {
  const present = new Set((remediation ?? []).map((r) => r.surface));
  return SURFACE_ORDER.filter((surface) => present.has(surface));
}
