import type { RowsOf, WidgetRow } from '@/view/evidence-panel';
import type { FindingWidgetModel } from '@/view/finding-widget';
import type { FindingOf } from '@sparkforensics/core/types';

export interface UnsupportedRuntimeRow extends WidgetRow<'unsupportedRuntime'> {
  finding: FindingOf<'unsupportedRuntime'>;
}

// The platform release is run-wide, so the widget shows one row.
export const unsupportedRuntimeRows: RowsOf<'unsupportedRuntime', UnsupportedRuntimeRow> = ({ findings }) => (
  findings.slice(0, 1).map((finding) => ({ findings: [finding], finding }))
);

export const unsupportedRuntimeModel: FindingWidgetModel<'unsupportedRuntime', UnsupportedRuntimeRow> = {
  type: 'unsupportedRuntime',
  rows: unsupportedRuntimeRows,
  stageOf: () => null,
  rowClassName: 'flex flex-col gap-1',
};
