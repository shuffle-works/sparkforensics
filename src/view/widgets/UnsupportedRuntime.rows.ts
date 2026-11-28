import { isStated, type RowsOf, type WidgetRow } from '@/view/evidence-panel';
import type { FindingWidgetModel } from '@/view/finding-widget';
import type { FindingOf } from '@sparkforensics/core/types';

export interface UnsupportedRuntimeRow extends WidgetRow<'unsupportedRuntime'> {
  finding: FindingOf<'unsupportedRuntime'>;
}

// The board row states the facts and the fix, so a stated finding has no evidence row.
export const unsupportedRuntimeRows: RowsOf<'unsupportedRuntime', UnsupportedRuntimeRow> = ({ findings, stated }) => (
  findings
    .filter((finding) => !isStated(finding, stated))
    .slice(0, 1)
    .map((finding) => ({ findings: [finding], finding }))
);

export const unsupportedRuntimeModel: FindingWidgetModel<'unsupportedRuntime', UnsupportedRuntimeRow> = {
  type: 'unsupportedRuntime',
  rows: unsupportedRuntimeRows,
  stageOf: () => null,
  rowClassName: 'flex flex-col gap-1',
};
