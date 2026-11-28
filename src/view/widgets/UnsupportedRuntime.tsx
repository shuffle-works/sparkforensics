import { platformReleaseLabel } from '@sparkforensics/core/view-model';
import { defineFindingWidget, type FindingRowProps } from '@/view/finding-widget';
import { unsupportedRuntimeModel, type UnsupportedRuntimeRow } from './UnsupportedRuntime.rows';

function Row({ row: { finding } }: FindingRowProps<UnsupportedRuntimeRow>) {
  const { recommendation } = finding;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        {platformReleaseLabel(finding.platform, finding.runtime)}: vendor support ended by <strong>{finding.valueText}</strong>
      </p>
      {recommendation ? <p className="pt-1">{recommendation}</p> : null}
    </>
  );
}

/** The run's platform release had passed its vendor's published end-of-support date. */
export const UnsupportedRuntime = defineFindingWidget(unsupportedRuntimeModel, { Row });
