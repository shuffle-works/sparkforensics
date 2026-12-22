import type * as Live from '@/view/core-usage-histogram-data';
import { notInExport } from './not-in-export';

// Stands in for src/view/core-usage-histogram-data.ts: an export holds only some stages' task
// data, and CoreUsageHistogram says so instead of loading.
export const gatherTaskIntervals: typeof Live.gatherTaskIntervals = notInExport('gatherTaskIntervals');

export const loadCoreUsageHistogram: typeof Live.loadCoreUsageHistogram = notInExport('loadCoreUsageHistogram');
