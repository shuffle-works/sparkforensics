import { useCallback } from 'react';

import * as recentFiles from '@sparkforensics/core/browser';
import { reassembleRollingEntries } from '@sparkforensics/core/analysis';
import { type RunSource, useIngest } from '@/store/useIngest';

/** Minimal shape needed from a persisted FileSystemFileHandle: recent-files.ts stores these as
 * opaque `unknown`, so callers narrow only what they actually call. */
export interface FileHandleLike {
  getFile: () => Promise<File>;
}

/** Reads all entries of a dropped directory (flat, one level; Spark's
 * rolling `eventlog_v2_*` format never nests) via the paginated
 * readEntries() API, which must be called repeatedly until it returns an
 * empty array. `dirEntry` is a FileSystemDirectoryEntry, a Web API with only
 * partial TS lib coverage, kept as `any` at this one boundary. */
async function readDirectoryFiles(dirEntry: any): Promise<File[]> {
  const reader = dirEntry.createReader();
  const allEntries: any[] = [];
  for (;;) {
    const batch: any[] = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) break;
    allEntries.push(...batch);
  }
  const fileEntries = allEntries.filter((entry) => entry.isFile);
  return Promise.all(
    fileEntries.map((entry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject))),
  );
}

/** How the drop zone and the dashboard take in a picked or dropped log. `onReject` gets the reason
 * when the input is refused before parsing starts, so the caller decides what stays on screen.
 * `onPick` hands the source to a compare slot instead of loading it. */
export function useLogIntake({ onReject, onPick }: { onReject: (message: string) => void; onPick?: (source: RunSource) => void }) {
  const { startLoad, startLoadFolder } = useIngest();

  const loadFile = useCallback(
    (file: File, handle?: FileHandleLike) => {
      if (onPick) onPick({ kind: 'file', id: recentFiles.entryId(file.name, file.size, file.lastModified), label: file.name, file, handle });
      else if (handle) startLoad(file, { handle });
      else startLoad(file);
    },
    [startLoad, onPick],
  );

  // Validate + reassemble a rolling-log folder's files before handing them to the worker, which
  // parses files in the exact order given with no reordering/dedup of its own.
  const loadFolder = useCallback(
    (files: File[]) => {
      const names = files.map((f) => f.name);
      if (!names.some((n) => /^events_\d+_/.test(n))) {
        onReject("This isn't a Spark rolling event-log directory. Choose file to load a single event log.");
        return;
      }
      let orderedNames: string[];
      try {
        orderedNames = reassembleRollingEntries(names);
      } catch (e) {
        onReject((e as Error).message);
        return;
      }
      const byName = new Map(files.map((f) => [f.name, f]));
      const orderedFiles = orderedNames.map((n) => byName.get(n)!);
      if (onPick) {
        const first = orderedFiles[0];
        onPick({ kind: 'folder', id: `folder:${first?.name ?? orderedNames[0]}`, label: `${orderedFiles.length}-file rolling log`, files: orderedFiles });
        return;
      }
      startLoadFolder(orderedFiles);
    },
    [startLoadFolder, onPick, onReject],
  );

  // Capture a persistable handle from a drop when the browser supports it,
  // otherwise fall back to the plain File. A dropped directory (rolling
  // eventlog_v2_* folder) takes priority over the single-file handling.
  const loadDrop = useCallback(
    async (dataTransfer: DataTransfer) => {
      const fallbackFile = dataTransfer.files[0];
      const item = dataTransfer.items?.[0] as any;
      const dirEntry = item?.webkitGetAsEntry?.();
      if (dirEntry && dirEntry.isDirectory) {
        try {
          loadFolder(await readDirectoryFiles(dirEntry));
        } catch {
          onReject('Could not read the dropped folder.');
        }
        return;
      }
      if (recentFiles.isSupported() && item?.getAsFileSystemHandle) {
        try {
          const handle = (await item.getAsFileSystemHandle()) as (FileHandleLike & { kind: string }) | null;
          if (handle && handle.kind === 'file') {
            loadFile(await handle.getFile(), handle);
            return;
          }
        } catch {
          onReject('Could not read the selected file.');
          return;
        }
      }
      if (fallbackFile) loadFile(fallbackFile);
    },
    [loadFile, loadFolder, onReject],
  );

  return { loadFile, loadFolder, loadDrop };
}
