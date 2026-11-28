import type { RowsOf, WidgetRow } from '@/view/evidence-panel';
import type { FindingWidgetModel } from '@/view/finding-widget';
import type { FindingOf } from '@sparkforensics/core/types';

export interface GravitonCandidateRow extends WidgetRow<'gravitonCandidate'> {
  finding: FindingOf<'gravitonCandidate'>;
}

// The platform and architecture are run-wide, so the widget shows one row.
export const gravitonCandidateRows: RowsOf<'gravitonCandidate', GravitonCandidateRow> = ({ findings }) => (
  findings.slice(0, 1).map((finding) => ({ findings: [finding], finding }))
);

export const gravitonCandidateModel: FindingWidgetModel<'gravitonCandidate', GravitonCandidateRow> = {
  type: 'gravitonCandidate',
  rows: gravitonCandidateRows,
  stageOf: () => null,
  rowClassName: 'flex flex-col gap-1',
};
