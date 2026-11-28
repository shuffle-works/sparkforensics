import { isStated, type RowsOf, type WidgetRow } from '@/view/evidence-panel';
import type { FindingWidgetModel } from '@/view/finding-widget';
import type { FindingOf } from '@sparkforensics/core/types';

export interface GravitonCandidateRow extends WidgetRow<'gravitonCandidate'> {
  finding: FindingOf<'gravitonCandidate'>;
}

// The board row states the facts and the fix, so a stated finding has no evidence row.
export const gravitonCandidateRows: RowsOf<'gravitonCandidate', GravitonCandidateRow> = ({ findings, stated }) => (
  findings
    .filter((finding) => !isStated(finding, stated))
    .slice(0, 1)
    .map((finding) => ({ findings: [finding], finding }))
);

export const gravitonCandidateModel: FindingWidgetModel<'gravitonCandidate', GravitonCandidateRow> = {
  type: 'gravitonCandidate',
  rows: gravitonCandidateRows,
  stageOf: () => null,
  rowClassName: 'flex flex-col gap-1',
};
