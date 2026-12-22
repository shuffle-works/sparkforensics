import type * as Live from '@/view/useLogIntake';
import { notInExport } from './not-in-export';

// Stands in for src/view/useLogIntake.ts (rolling-log reassembly, recent files).
export const useLogIntake: typeof Live.useLogIntake = () => ({
  loadFile: notInExport('loadFile'),
  loadFolder: notInExport('loadFolder'),
  loadDrop: notInExport('loadDrop'),
});
