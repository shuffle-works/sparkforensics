import { noWasteModel } from '../../impact-model.ts';
import type { Finding, FindingOf } from '../../types.ts';
import type { PlatformId } from '../../run-platform.ts';
import { endOfSupport } from '../../platform-support.ts';
import { defineAppDetector } from '../define.ts';
import { platformReleaseLabel } from '../presentation-shared.ts';
import type { TextFinding } from '../finding-bases.ts';
import type { AllKeys } from '../../finding-types.ts';
import type { DiscriminatorSlot } from '../../finding-meta.ts';

export interface UnsupportedRuntimeEvidence {
  platform: PlatformId;
  // The platform's own release name: an EMR release label, or a Databricks runtime as "major.minor".
  runtime: string;
}

// valueText is the ISO date (UTC) from which the vendor no longer supports the release.
export interface UnsupportedRuntimeFinding extends TextFinding<'unsupportedRuntime'>, UnsupportedRuntimeEvidence {}

export const unsupportedRuntimeDetector = defineAppDetector({
  // No docAnchor: the upstream tuning reference has no section for a platform-specific finding.
  type: 'unsupportedRuntime', order: 96, bandPolicy: 'own', fixEffort: 'rearchitect', version: 1,
  emits: ['unsupportedRuntime'],
  thresholds: {},
  detect(ctx): Finding | null {
    const platform = ctx.app?.platform;
    const startTime = ctx.app?.startTime;
    if (platform == null || startTime == null) return null;
    const supportEnded = endOfSupport(platform);
    if (supportEnded == null || startTime < Date.parse(supportEnded)) return null;
    return {
      type: 'unsupportedRuntime', stageId: null, impactBand: 'info',
      platform: platform.id, runtime: platform.runtime,
      metric: 'supportEnded', valueText: supportEnded,
      recommendation: `${platformReleaseLabel(platform.id, platform.runtime)} left vendor support on ${supportEnded}, before this run started, so it gets no fixes or security patches. Move the job to a supported release and compare its runtime and output before switching.`,
    };
  },
  estimate: noWasteModel,
});

/** What this detector emits per finding type: its finding members and their public evidence. */
export interface Emits {
  unsupportedRuntime: { finding: UnsupportedRuntimeFinding; evidence: UnsupportedRuntimeEvidence };
}

export declare const emits: Emits;

export const detectors = [unsupportedRuntimeDetector] as const;

/** The public evidence fields per emitted type, as the evidence report lists them. */
export const evidenceKeys = {
  unsupportedRuntime: ['platform', 'runtime'],
} as const satisfies {
  unsupportedRuntime: readonly AllKeys<UnsupportedRuntimeEvidence>[];
};

/** The fields that tell sibling findings apart in their id (see findingId). */
export const idDiscriminators = {
  unsupportedRuntime: [],
} as const satisfies {
  unsupportedRuntime: readonly (DiscriminatorSlot & AllKeys<FindingOf<'unsupportedRuntime'>>)[];
};
