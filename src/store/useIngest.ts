import { useCallback } from 'react';
import { toast } from 'sonner';
import { createIngestClient, createModelCallbacks, analyzeRun, comparedRun, isShsErrorCode } from '@sparkforensics/core/analysis';
import { deserializeRun, emptyAppModel, flaggedStageIds, serializeRun } from '@sparkforensics/core/export';
import { runLabel } from './run-label';
import * as recentFiles from '@sparkforensics/core/browser';
import { SHS_RECOVERY_MESSAGES } from './shs-recovery-messages';
import { snapshotOf, store } from './store';
import type { AppModel, TaskData } from '@sparkforensics/core/types';

interface Opts { makeClient?: () => ReturnType<typeof createIngestClient>; }

export interface NormalizedShsRequest {
  baseUrl: string;
  appId: string;
  attemptId: string | null;
}

export interface ShsLoadError {
  source: 'shs';
  code: string;
  message?: string;
}

/** A chosen-but-not-yet-parsed run for the two-slot compare flow; parsing is
 * deferred to `startCompareLoad`. `id` matches sessionCache / recentFiles keying
 * so a parsed source snapshots under the same id the comparison later resolves. */
export type RunSource =
  | { kind: 'file'; id: string; label: string; file: File; handle?: unknown }
  | { kind: 'folder'; id: string; label: string; files: File[] }
  | { kind: 'url'; id: string; label: string; request: NormalizedShsRequest }
  | { kind: 'recent'; id: string; label: string; handle?: unknown }
  /** Already parsed this session: its snapshot is in `sessionCache`, so the
   * compare load reuses it instead of parsing it again. */
  | { kind: 'cached'; id: string; label: string };

/** How a compare-load error names each slot: slot A is the baseline, slot B the candidate. */
const COMPARE_RUN_NAME = { A: 'Baseline', B: 'Candidate' } as const;

/** recent-files.ts stores FileSystemFileHandles as opaque `unknown`; callers
 * narrow only what they actually call. */
interface FileHandleLike {
  getFile: () => Promise<File>;
}

/** Outcome of `pickRecent`, telling callers whether to refresh their recent-files
 * listing: 'restored' and 'gone' changed persisted state and warrant a refresh;
 * 'started' and 'noop' don't. */
type PickResult = 'restored' | 'started' | 'gone' | 'noop';

// Module-level singleton, not a `useRef`: `useIngest()` is called independently
// from DropZone, Dashboard, and FileSwitcher, so a per-hook-instance ref would
// give whichever instance didn't drive `startLoad` an always-null `clientRef`
// (Dashboard's `getTaskData` would then throw for any un-cached stage). There is
// only ever one active worker client for the whole app.
const clientRef: { current: ReturnType<typeof createIngestClient> | null } = { current: null };
// Handle + metadata for the file being parsed, so `runDone` can call
// `recentFiles.add` on success. Null for handle-less loads (folder / SHS-fetch).
const pendingRef: { current: { handle: unknown; name: string; size: number; lastModified: number } | null } = { current: null };

// Names a run that has no file identity (a folder or a History Server fetch).
let runSequence = 0;

const isShsLoadError = (e: unknown): e is ShsLoadError => {
  const error = e as Partial<ShsLoadError> | null;
  return error?.source === 'shs' && isShsErrorCode(error.code);
};

const errorMessage = (e: unknown): string => {
  if (isShsLoadError(e)) {
    const recovery = SHS_RECOVERY_MESSAGES[e.code as keyof typeof SHS_RECOVERY_MESSAGES];
    return e.message ? `${recovery} ${e.message}` : recovery;
  }
  return (e as { message?: string } | null)?.message ?? String(e);
};

// Ends a single-run load that failed before its run was ready: the run it replaced goes back on
// screen and the error is a toast. With no replaced run, the error is the page's.
function failLoad(message: string) {
  const { replacedRun, resetModel, setActiveFile, installRun, setShsParsing, setError } = store.getState();
  if (!replacedRun) {
    setShsParsing(false);
    setError(message);
    return;
  }
  clientRef.current?.terminate();
  clientRef.current = null;
  pendingRef.current = null;
  resetModel();
  store.setState({ comparison: replacedRun.comparison });
  setActiveFile(replacedRun.activeFileId);
  installRun(deserializeRun(replacedRun.snapshot), replacedRun.runKey);
  toast.error(message);
}

export function useIngest(opts: Opts = {}) {
  const make = opts.makeClient ?? createIngestClient;

  // Per-task detail of the run on screen: what is cached, else what the run's worker returns. A run
  // without a worker (restored, drilled into) holds only the stages it prefetched.
  const getTaskData = useCallback(async (stageId: number): Promise<TaskData> => {
    const { run, taskDataCache } = store.getState();
    const cached = taskDataCache.get(stageId);
    if (cached) return cached;
    if (run?.taskData.kind !== 'worker') throw new Error(`Task data for stage ${stageId} is not available for this run.`);
    const data = await run.taskData.request(stageId);
    // The reader may have moved to another run while the worker answered.
    if (store.getState().run === run) store.getState().setTaskData(stageId, data);
    return data;
  }, []);

  // Parse completion. A failure before the run is ready (analysis throws on odd log data) ends the
  // load through failLoad, never an endless "Parsing" screen. After ready the dashboard works,
  // so a failure in the task-data prefetch or the recent-files bookkeeping is only logged: both
  // are conveniences (stage data loads on demand), and an error screen would discard a good run.
  const runDone = useCallback(async (parsed: AppModel, client: ReturnType<typeof createIngestClient>) => {
    let run: ReturnType<typeof analyzeRun>;
    const runKey = store.getState().activeFileId ?? `run-${++runSequence}`;
    try {
      run = analyzeRun(parsed, { taskData: { kind: 'worker', request: (stageId) => client.requestTaskData(stageId) } });
      store.getState().installRun(run, runKey);
    } catch (e) {
      client.terminate();
      failLoad(`Could not analyze this log: ${errorMessage(e)}`);
      return;
    }

    try {
      const prefetched = await client.prefetchFlaggedStages(flaggedStageIds(run.catalog));
      // The reader may have moved to another run while the worker answered.
      if (store.getState().run === run) {
        store.getState().setTaskDataBatch(prefetched.map(({ stageId, metrics, fieldNames }) => [stageId, { metrics, fieldNames }]));
      }
    } catch (e) {
      console.warn('Stage data prefetch failed; stages load on demand:', e);
    }

    const pending = pendingRef.current;
    if (pending?.handle) {
      const issueCount = new Set(run.catalog.map((f) => f.stageId ?? `app:${f.type}`)).size;
      try {
        await recentFiles.add({
          handle: pending.handle,
          name: pending.name,
          size: pending.size,
          lastModified: pending.lastModified,
          appName: run.appModel.app?.name ?? null,
          issueCount,
        });
      } catch (e) {
        console.warn('Could not add this file to the recent list:', e);
      }
    }
  }, []);

  // Snapshots the active file into sessionCache so switching away from it can be
  // restored or compared later. Skips a fresh/empty model.
  const cacheCurrentSnapshot = useCallback(() => {
    const s = store.getState();
    const snapshot = snapshotOf(s);
    if (s.activeFileId != null && snapshot?.app) s.sessionCache.set(s.activeFileId, snapshot);
  }, []);

  const begin = useCallback((onError: (error: unknown) => void = (e) => failLoad(errorMessage(e))) => {
    cacheCurrentSnapshot();
    const current = store.getState();
    const snapshot = snapshotOf(current);
    // A load that supersedes an unfinished one still replaces the run that one replaced.
    const replacedRun = snapshot && current.runKey != null
      ? { snapshot, runKey: current.runKey, activeFileId: current.activeFileId, comparison: current.comparison }
      : current.replacedRun;
    clientRef.current?.terminate();
    store.getState().resetModel();
    store.getState().setReplacedRun(replacedRun);
    store.getState().setStatus('parsing');
    store.getState().setActiveFile(null);
    pendingRef.current = null;
    const client = make();
    clientRef.current = client;
    // The load owns the model it builds; the store receives the run only once it is analyzed.
    const parsed = emptyAppModel();
    return createModelCallbacks(parsed, {
      onProgress: (p) =>
        store.getState().setParse({ pct: p.pct ?? 0, lines: p.linesProcessed }),
      onDone: () => { void runDone(parsed, client); },
      onError,
    });
  }, [make, runDone, cacheCurrentSnapshot]);

  const startLoad = useCallback((file: File, o?: { handle?: unknown; id?: string }) => {
    const cb = begin();
    const id = o?.id ?? recentFiles.entryId(file.name, file.size, file.lastModified);
    store.getState().setActiveFile(id);
    if (o?.handle) {
      pendingRef.current = { handle: o.handle, name: file.name, size: file.size, lastModified: file.lastModified };
    }
    clientRef.current!.startParse(file, cb);
  }, [begin]);

  const startLoadFolder = useCallback((files: FileList | File[]) => {
    const cb = begin(); clientRef.current!.startParseFiles(Array.from(files), cb);
  }, [begin]);

  const startLoadFromUrl = useCallback((request: NormalizedShsRequest, onShsError: (error: ShsLoadError) => void) => {
    // Both routes clear `shsParsing`, so the intake stops showing "Fetching…" and re-enables Fetch.
    const cb = begin((error) => {
      if (isShsLoadError(error) && !store.getState().replacedRun) {
        store.getState().resetModel();
        onShsError(error);
        return;
      }
      failLoad(errorMessage(error));
    });
    // Mark this parse SHS-sourced (begin() cleared the flag) so the intake stays
    // mounted for in-place progress/recovery.
    store.getState().setShsParsing(true);
    clientRef.current!.startParseFromUrl(request, cb);
  }, [begin]);

  const resetToDropZone = useCallback(() => {
    // Snapshot the active run before discarding it, so it stays reachable for
    // comparison; otherwise sequential loads leave only the newest run.
    cacheCurrentSnapshot();
    clientRef.current?.terminate();
    store.getState().resetModel();
    store.getState().setStatus('idle');
  }, [cacheCurrentSnapshot]);

  // Abandons an in-flight parse. Unlike resetToDropZone it never snapshots:
  // the half-built model has no findings and must not be restored later.
  const cancelParse = useCallback(() => {
    clientRef.current?.terminate();
    clientRef.current = null;
    pendingRef.current = null;
    store.getState().resetModel();
    store.getState().setActiveFile(null);
    store.getState().setStatus('idle');
  }, []);

  // Switches to a recent-files entry: restores instantly from sessionCache when
  // a snapshot exists, otherwise re-parses from its handle.
  const pickRecent = useCallback(async (id: string, handle?: unknown): Promise<PickResult> => {
    const s = store.getState();
    if (id === s.activeFileId) return 'noop';

    const snap = s.sessionCache.get(id);
    if (snap) {
      cacheCurrentSnapshot();
      clientRef.current?.terminate();
      clientRef.current = null;
      store.getState().setActiveFile(id);
      store.getState().installRun(deserializeRun(snap), id);
      // Only reorders the recent list: an IndexedDB failure must not reject after the run is shown.
      await recentFiles.touch(id).catch((e) => console.warn('Could not update the recent list:', e));
      return 'restored';
    }

    const resolvedHandle = (handle as FileHandleLike | undefined) ?? (await recentFiles.getHandle(id));
    if (!resolvedHandle) return 'gone';
    const granted = await recentFiles.ensurePermission(resolvedHandle);
    if (!granted) return 'gone';
    let file: File;
    try {
      file = await resolvedHandle.getFile();
    } catch (err) {
      const isGone = err instanceof DOMException && (err.name === 'NotFoundError' || err.name === 'NotAllowedError');
      if (isGone) {
        await recentFiles.remove(id).catch(() => {});
        s.sessionCache.delete(id);
      }
      return 'gone';
    }

    startLoad(file, { handle: resolvedHandle, id });
    return 'started';
  }, [startLoad, cacheCurrentSnapshot]);

  // Pure read: resolves the two snapshots from sessionCache. Safe during render
  // (the active run is snapshotted into the cache by `openComparison`).
  const prepareComparison = useCallback((baselineId: string, candidateId: string) => {
    const cache = store.getState().sessionCache;
    const base = cache.get(baselineId), cand = cache.get(candidateId);
    if (!base || !cand) return null;
    return {
      baseline: { label: runLabel(baselineId), snapshot: comparedRun(deserializeRun(base)) },
      candidate: { label: runLabel(candidateId), snapshot: comparedRun(deserializeRun(cand)) },
    };
  }, []);

  // Resolves a RunSource's File(s) at compare time (recent/file handles may need
  // a permission re-grant). Returns null with a set error when unreadable, so the
  // caller aborts the compare.
  const resolveSourceInput = useCallback(async (
    source: RunSource,
    which: 'A' | 'B',
  ): Promise<{ start: (h: ReturnType<typeof createModelCallbacks>) => void } | null> => {
    if (source.kind === 'file') return { start: (h) => clientRef.current!.startParse(source.file, h) };
    if (source.kind === 'folder') return { start: (h) => clientRef.current!.startParseFiles(source.files, h) };
    if (source.kind === 'url') return { start: (h) => clientRef.current!.startParseFromUrl(source.request, h) };
    // `load` in startCompareLoad never parses a cached source.
    if (source.kind === 'cached') return null;
    // recent: resolve the persisted handle to a File, re-granting permission.
    const handle = (source.handle as FileHandleLike | undefined) ?? (await recentFiles.getHandle(source.id));
    if (!handle) { store.getState().setError(`${COMPARE_RUN_NAME[which]}: this recent file is no longer available.`); return null; }
    const granted = await recentFiles.ensurePermission(handle);
    if (!granted) { store.getState().setError(`${COMPARE_RUN_NAME[which]}: permission to read this file was denied.`); return null; }
    let file: File;
    try { file = await handle.getFile(); }
    catch { store.getState().setError(`${COMPARE_RUN_NAME[which]}: this recent file could not be read.`); return null; }
    return { start: (h) => clientRef.current!.startParse(file, h) };
  }, []);

  // Snapshots the just-parsed run into sessionCache under `id`, analyzed as runDone does but with
  // no store install or recent-files side effects: this run is a comparison operand, not the
  // active dashboard.
  const snapshotParsedRun = useCallback((id: string, parsed: AppModel) => {
    store.getState().sessionCache.set(id, serializeRun(analyzeRun(parsed)));
  }, []);

  // Sequential two-run compare over the single worker:
  // parse A → snapshot A → parse B → snapshot B → openComparison(idA, idB).
  const startCompareLoad = useCallback((a: RunSource, b: RunSource) => {
    const abort = (which: 'A' | 'B', e: unknown) => {
      clientRef.current?.terminate();
      store.getState().setCompareLoad(null);
      store.getState().setComparisonActive(false);
      store.getState().setError(`${COMPARE_RUN_NAME[which]}: ${errorMessage(e)}`);
    };

    const parseInto = async (source: RunSource, which: 'A' | 'B', onDone: (parsed: AppModel) => void) => {
      try {
        clientRef.current?.terminate();
        store.getState().resetModel();
        store.getState().setActiveFile(source.id);
        // Set progress AFTER resetModel (which clears compareLoad) so the
        // "Parsing run N of 2" indicator can observe {current}.
        store.getState().setCompareLoad({ current: which === 'A' ? 1 : 2 });
        clientRef.current = make();
        const resolved = await resolveSourceInput(source, which);
        if (!resolved) {
          // resolveSourceInput already set a run-named error; tear down directly
          // rather than routing through abort (which would prefix the run's name again).
          clientRef.current?.terminate();
          store.getState().setCompareLoad(null);
          store.getState().setComparisonActive(false);
          return;
        }
        const parsed = emptyAppModel();
        const cb = createModelCallbacks(parsed, {
          onProgress: (p) => store.getState().setParse({ pct: p.pct ?? 0, lines: p.linesProcessed }),
          // A throw here (snapshotting, or opening the comparison) would otherwise leave the
          // "Parsing run N of 2" screen up forever.
          onDone: () => {
            try { onDone(parsed); } catch (e) { abort(which, e); }
          },
          onError: (e) => abort(which, e),
        });
        resolved.start(cb);
      } catch (e) {
        abort(which, e);
      }
    };

    // A cached source is already snapshotted: skip straight to the next run.
    const load = (source: RunSource, which: 'A' | 'B', next: () => void) => {
      if (source.kind === 'cached') {
        if (!store.getState().sessionCache.has(source.id)) {
          store.getState().setError(`${COMPARE_RUN_NAME[which]}: this run is no longer loaded. Load its event log again.`);
          return;
        }
        next();
        return;
      }
      void parseInto(source, which, (parsed) => {
        snapshotParsedRun(source.id, parsed);
        next();
      });
    };

    load(a, 'A', () => {
      load(b, 'B', () => {
        store.getState().setCompareLoad(null);
        // Clear activeFileId so openComparison's auto-snapshot guard skips it:
        // both runs are already cached via snapshotParsedRun, and re-snapshotting
        // b.id off the store's empty top-level catalog would clobber b's snapshot.
        store.getState().setActiveFile(null);
        store.getState().setCompareSeed(null);
        store.getState().openComparison(a.id, b.id);
      });
    });
  }, [make, resolveSourceInput, snapshotParsedRun]);

  // "Compare with another run" from a dashboard: keep the open run as the baseline
  // (resetToDropZone snapshots it, which needs app) and open the landing's compare view with
  // that slot already filled, so the reader only picks the other run.
  const compareWithAnotherRun = useCallback(() => {
    const s = store.getState();
    const id = s.activeFileId;
    if (id == null || !s.run?.appModel.app) return;
    resetToDropZone();
    store.getState().setCompareSeed({ id, label: runLabel(id) });
  }, [resetToDropZone]);

  // Drill from the comparison page into one cached run's dashboard, keeping the
  // comparison paused (ids retained) and the other run's snapshot intact.
  const drillIntoRun = useCallback((id: string) => {
    const s = store.getState();
    const snap = s.sessionCache.get(id);
    if (!snap) return;
    clientRef.current?.terminate();
    clientRef.current = null;
    store.getState().setActiveFile(id);
    store.getState().installRun(deserializeRun(snap), id);
    store.getState().setComparisonActive(false);
  }, []);

  return { startLoad, startLoadFolder, startLoadFromUrl, resetToDropZone, cancelParse, getTaskData, pickRecent, prepareComparison, startCompareLoad, drillIntoRun, compareWithAnotherRun };
}
