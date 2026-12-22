import type { TaskData } from '@sparkforensics/core/types';
import { useStore } from '@/store/store';

export interface LiveTaskData {
  /** True when there is no per-task detail to ask for (no source on the run, or a snapshot that
   * does not hold the stage): callers skip the fetch and say the detail is not available. */
  unavailable: boolean;
  /** `getTaskData`, unchanged, or `undefined` when `unavailable`. */
  getTaskData: ((id: number) => Promise<TaskData>) | undefined;
}

/** Gates a widget's `getTaskData` prop on the run's task data source in one place, for the
 * widgets that fetch per-task detail on demand (CoreUsageHistogram,
 * StageDetailDialog, StageTaskSpread). Pass `stageId` when the widget reads one stage: a snapshot
 * holds only some stages. */
export function useLiveTaskData(
  getTaskData: (id: number) => Promise<TaskData>,
  stageId?: number,
): LiveTaskData {
  const unavailable = useStore((s) => {
    const source = s.run?.taskData;
    if (source?.kind === 'snapshot') return stageId !== undefined && !source.stages.has(stageId);
    return source?.kind === 'none';
  });
  return { unavailable, getTaskData: unavailable ? undefined : getTaskData };
}
