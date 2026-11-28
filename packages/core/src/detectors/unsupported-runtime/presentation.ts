import type { FindingPresentation } from '../../finding-presentation.ts';

export const presentation = {
  unsupportedRuntime: {
    name: 'unsupported runtime',
    tag: 'EOS',
    family: 'setup',
    pitch: 'The run used a platform release that its vendor no longer supports.',
    thresholdSummary: () => 'a platform release whose published end-of-support date, or the date its vendor page confirmed end of life, is on or before the run start',
    actionLabel: () => 'Upgrade the release',
    genericRecommendation: () => 'Move the job to a release the platform vendor still supports.',
  },
} as const satisfies {
  unsupportedRuntime: FindingPresentation<'unsupportedRuntime'>;
};
