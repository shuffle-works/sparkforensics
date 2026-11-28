import type { FindingPresentation } from '../../finding-presentation.ts';

export const presentation = {
  gravitonCandidate: {
    name: 'Arm instances',
    tag: 'ARCH',
    family: 'cost',
    pitch: 'The run used non-Arm instances on a platform that offers lower-priced Arm instances.',
    thresholdSummary: () => 'an x86_64 driver on a platform release with documented Arm instance support',
    actionLabel: () => 'Try Arm instances',
    genericRecommendation: () => 'Try an Arm (Graviton) instance type of the same size after checking that native libraries ship arm64 builds.',
  },
} as const satisfies {
  gravitonCandidate: FindingPresentation<'gravitonCandidate'>;
};
