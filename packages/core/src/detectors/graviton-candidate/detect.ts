import { noWasteModel } from '../../impact-model.ts';
import type { Finding, FindingOf } from '../../types.ts';
import type { PlatformId, RunPlatform } from '../../run-platform.ts';
import { defineAppDetector } from '../define.ts';
import type { TextFinding } from '../finding-bases.ts';
import type { AllKeys } from '../../finding-types.ts';
import type { DiscriminatorSlot } from '../../finding-meta.ts';

export interface GravitonCandidateEvidence {
  platform: PlatformId;
  // The platform's own release name: an EMR release label, or a Databricks runtime as "major.minor".
  runtime: string;
}

// valueText is the driver's CPU architecture, always 'x86_64' here.
export interface GravitonCandidateFinding extends TextFinding<'gravitonCandidate'>, GravitonCandidateEvidence {}

const PLATFORM_NAMES: Record<PlatformId, string> = { emr: 'Amazon EMR', databricks: 'Databricks on AWS' };

// The first release from which the vendor documents Arm (Graviton) instances for a run like this one.
// EMR: m6g from emr-5.30.0, emr-6.1.0 and emr-7.0.0 (EMR supported instance types). Databricks: the
// docs list Graviton from Runtime 9.1 LTS (non-Photon) and 10.2 (Photon), but Python UDFs and the
// ML runtime need 15.2 and 15.4 (compute configuration reference), so those releases stay silent.
function armSupported({ id, major, minor, ml }: RunPlatform): boolean {
  if (id === 'emr') return major >= 7 || (major === 6 && minor >= 1) || (major === 5 && minor >= 30);
  return ml ? major > 15 || (major === 15 && minor >= 4) : major > 15 || (major === 15 && minor >= 2);
}

export const gravitonCandidateDetector = defineAppDetector({
  // No docAnchor: the upstream tuning reference has no section for a platform-specific finding.
  type: 'gravitonCandidate', order: 95, bandPolicy: 'own', fixEffort: 'rearchitect', version: 1,
  emits: ['gravitonCandidate'],
  thresholds: {},
  detect(ctx): Finding | null {
    const platform = ctx.app?.platform;
    if (platform == null || platform.arch !== 'x86_64' || platform.gpu || !armSupported(platform)) return null;
    const name = PLATFORM_NAMES[platform.id];
    return {
      type: 'gravitonCandidate', stageId: null, impactBand: 'info',
      platform: platform.id, runtime: platform.runtime,
      metric: 'cpuArchitecture', valueText: platform.arch,
      confidence: 'low',
      validationRequired: 'The log records the driver architecture and the platform release, not the instance types, the job\'s native libraries or whether this workload gains from Arm. Run the job on an Arm cluster and compare runtime and cost before switching.',
      recommendation: `The driver ran on x86_64 on ${name} ${platform.runtime}. This release supports Arm (Graviton) instances, which AWS states give better price-to-performance than comparable x86_64 types. Try an Arm instance type of the same size, after checking that the job's native libraries ship arm64 builds.`,
    };
  },
  estimate: noWasteModel,
});

/** What this detector emits per finding type: its finding members and their public evidence. */
export interface Emits {
  gravitonCandidate: { finding: GravitonCandidateFinding; evidence: GravitonCandidateEvidence };
}

export declare const emits: Emits;

export const detectors = [gravitonCandidateDetector] as const;

/** The public evidence fields per emitted type, as the evidence report lists them. */
export const evidenceKeys = {
  gravitonCandidate: ['platform', 'runtime'],
} as const satisfies {
  gravitonCandidate: readonly AllKeys<GravitonCandidateEvidence>[];
};

/** The fields that tell sibling findings apart in their id (see findingId). */
export const idDiscriminators = {
  gravitonCandidate: [],
} as const satisfies {
  gravitonCandidate: readonly (DiscriminatorSlot & AllKeys<FindingOf<'gravitonCandidate'>>)[];
};
