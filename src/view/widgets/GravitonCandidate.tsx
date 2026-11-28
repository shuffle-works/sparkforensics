import { platformReleaseLabel } from '@sparkforensics/core/view-model';
import { defineFindingWidget, type FindingRowProps } from '@/view/finding-widget';
import { gravitonCandidateModel, type GravitonCandidateRow } from './GravitonCandidate.rows';

function Row({ row: { finding } }: FindingRowProps<GravitonCandidateRow>) {
  const { recommendation } = finding;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Driver architecture: <strong>{finding.valueText}</strong> on {platformReleaseLabel(finding.platform, finding.runtime)}
      </p>
      {recommendation ? <p className="pt-1">{recommendation}</p> : null}
    </>
  );
}

/** The run's platform and release support Arm instances, and its driver ran on x86_64. */
export const GravitonCandidate = defineFindingWidget(gravitonCandidateModel, { Row });
