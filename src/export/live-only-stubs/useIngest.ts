import type * as Live from '@/store/useIngest';
import { store } from '@/store/store';
import { notInExport } from './not-in-export';

// Stands in for src/store/useIngest.ts (parser worker, analyzer, recent files).
export const useIngest: typeof Live.useIngest = () => ({
  startLoad: notInExport('startLoad'),
  startLoadFolder: notInExport('startLoadFolder'),
  startLoadFromUrl: notInExport('startLoadFromUrl'),
  resetToDropZone: notInExport('resetToDropZone'),
  cancelParse: notInExport('cancelParse'),
  // Widgets ask only for the stages the export holds (useLiveTaskData).
  getTaskData: async (stageId) => {
    const data = store.getState().taskDataCache.get(stageId);
    if (!data) throw new Error(`Task data for stage ${stageId} is not part of this exported dashboard.`);
    return data;
  },
  pickRecent: notInExport('pickRecent'),
  prepareComparison: notInExport('prepareComparison'),
  startCompareLoad: notInExport('startCompareLoad'),
  drillIntoRun: notInExport('drillIntoRun'),
  compareWithAnotherRun: notInExport('compareWithAnotherRun'),
});
