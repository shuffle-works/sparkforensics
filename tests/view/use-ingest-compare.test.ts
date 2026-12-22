// @vitest-environment jsdom
import { test, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { store, selectAppModel } from '@/store/store';
import { emptyAppModel } from '@sparkforensics/core/export';
import { useIngest } from '@/store/useIngest';
import type { RunSource } from '@/store/useIngest';
import { serializeRun, type SerializedRun } from '@sparkforensics/core/export';
import * as recentFiles from '@sparkforensics/core/browser';
import { makeRun, runState } from './_shared/run';

// A Map that records every set(key, value), so a test can prove a snapshot was
// written exactly once for a key (i.e. never clobbered by a redundant re-write).
class RecordingMap<K, V> extends Map<K, V> {
  sets: Array<[K, V]> = [];
  set(k: K, v: V): this { this.sets.push([k, v]); return super.set(k, v); }
}

// A fake ingest client whose parse methods synchronously drive onApp + onDone,
// so a two-run compare completes without a real worker.
function makeFakeClient(appNameByCall: string[]) {
  let call = 0;
  return {
    startParse: (_file: File, h: any) => {
      const name = appNameByCall[call++];
      h.onApp?.({ id: name, name });
      h.onDone?.({ skippedLines: 0 });
    },
    startParseFiles: (_files: File[], h: any) => { const name = appNameByCall[call++]; h.onApp?.({ id: name, name }); h.onDone?.({ skippedLines: 0 }); },
    startParseFromUrl: (_r: any, h: any) => { const name = appNameByCall[call++]; h.onApp?.({ id: name, name }); h.onDone?.({ skippedLines: 0 }); },
    prefetchFlaggedStages: async () => [],
    requestTaskData: async () => ({ metrics: [], fieldNames: [] }),
    terminate: () => {},
  };
}

const fileSource = (id: string, name: string): RunSource => ({ kind: 'file', id, label: name, file: new File(['{}'], name) });

// A finished run as the session cache stores it.
const runSnapshot = (name: string, skippedLines?: number): SerializedRun => serializeRun(makeRun({
  appModel: { ...emptyAppModel(), app: { name } as any, ...(skippedLines === undefined ? {} : { skippedLines }) },
  taskData: { kind: 'none' },
}));

beforeEach(() => {
  store.getState().resetModel();
  store.setState({ sessionCache: new Map(), activeFileId: null, compareSeed: null });
});

test('startCompareLoad parses A then B, snapshots both, opens the comparison', async () => {
  const client = makeFakeClient(['SameApp', 'SameApp']);
  // Record every sessionCache.set so we can prove the candidate's snapshot is written
  // once (by snapshotParsedRun) and never clobbered by openComparison.
  const cache = new RecordingMap<string, SerializedRun>();
  store.setState({ sessionCache: cache });
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  await act(async () => {
    result.current.startCompareLoad(fileSource('a::1::2', 'a.log'), fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(cache.has('a::1::2')).toBe(true);
  expect(cache.has('b::3::4')).toBe(true);
  expect(store.getState().comparison).toEqual({ active: true, baselineId: 'a::1::2', candidateId: 'b::3::4' });
  expect(store.getState().compareLoad).toBeNull();

  // snapshotParsedRun must derive the evidence-availability ledger
  // before capturing, so drilling into a compare operand's dashboard doesn't
  // restore a null ledger.
  expect((cache.get('a::1::2') as any)?.evidenceAvailability).not.toBeNull();
  expect((cache.get('b::3::4') as any)?.evidenceAvailability).not.toBeNull();

  // The candidate's snapshot is set exactly once (by snapshotParsedRun) and
  // never overwritten by openComparison's auto-snapshot.
  const bSets = cache.sets.filter(([k]) => k === 'b::3::4');
  expect(bSets.length).toBe(1);
  expect(cache.get('b::3::4')).toBe(bSets[0][1]);
  // activeFileId is cleared before openComparison, so its guard skips the
  // harmful re-snapshot of the active run.
  expect(store.getState().activeFileId).toBeNull();
});

test('startCompareLoad exposes compareLoad progress while each run parses', async () => {
  // {current} must be observable when each run's parse begins, not wiped
  // synchronously by resetModel before any render.
  const observed: Array<{ current: 1 | 2 } | null> = [];
  const client = {
    ...makeFakeClient(['A', 'B']),
    startParse: (_f: File, h: any) => {
      observed.push(store.getState().compareLoad);
      h.onApp?.({ id: 'X', name: 'X' });
      h.onDone?.({ skippedLines: 0 });
    },
  };
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  await act(async () => {
    result.current.startCompareLoad(fileSource('a::1::2', 'a.log'), fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(observed).toEqual([{ current: 1 }, { current: 2 }]);
  expect(store.getState().compareLoad).toBeNull();
});

test('a recent-source that is gone surfaces a run-named error prefixed exactly once', async () => {
  // resolveSourceInput already prefixes "Candidate: "; the abort path must not
  // prefix it again.
  const getHandleSpy = vi.spyOn(recentFiles, 'getHandle').mockResolvedValue(null as any);
  const client = makeFakeClient(['A']);
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  await act(async () => {
    result.current.startCompareLoad(
      fileSource('a::1::2', 'a.log'),
      { kind: 'recent', id: 'b::3::4', label: 'b.log' },
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  const msg = store.getState().errorMessage ?? '';
  expect(msg).toBe('Candidate: this recent file is no longer available.');
  expect(msg.match(/Candidate:/g)).toHaveLength(1);
  expect(store.getState().compareLoad).toBeNull();
  expect(store.getState().comparison.active).toBe(false);
  getHandleSpy.mockRestore();
});

test('a parse error on the candidate aborts the compare and surfaces a run-named error', async () => {
  const client = {
    ...makeFakeClient(['SameApp']),
    startParse: vi.fn()
      .mockImplementationOnce((_f: File, h: any) => { h.onApp?.({ id: 'A', name: 'A' }); h.onDone?.({ skippedLines: 0 }); })
      .mockImplementationOnce((_f: File, h: any) => { h.onError?.({ message: 'bad zstd' }); }),
  };
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  await act(async () => {
    result.current.startCompareLoad(fileSource('a::1::2', 'a.log'), fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(store.getState().errorMessage).toMatch(/^Candidate: /);
  expect(store.getState().compareLoad).toBeNull();
  expect(store.getState().comparison.active).toBe(false);
});

test('drillIntoRun restores one cached run without evicting the other', () => {
  store.setState({
    sessionCache: new Map([['a::1::2', runSnapshot('A')], ['b::3::4', runSnapshot('B')]]),
    comparison: { active: true, baselineId: 'a::1::2', candidateId: 'b::3::4' },
  });
  const { result } = renderHook(() => useIngest());
  const runs = new Set<unknown>();
  const unsubscribe = store.subscribe((next, previous) => {
    if (next.run !== previous.run) runs.add(next.run);
  });
  act(() => result.current.drillIntoRun('a::1::2'));
  unsubscribe();
  // One store update installs the restored run, interpretation included.
  expect(runs.size).toBe(1);
  expect(store.getState().run?.appModel.app?.name).toBe('A');
  expect(store.getState().runKey).toBe('a::1::2');
  expect(store.getState().activeFileId).toBe('a::1::2');
  expect(store.getState().status).toBe('ready');
  expect(store.getState().comparison.active).toBe(false);
  expect(store.getState().sessionCache.has('b::3::4')).toBe(true); // not evicted
});

test('compareWithAnotherRun keeps the open run as a cached baseline and seeds the landing compare view', async () => {
  const cache = new Map<string, SerializedRun>();
  store.setState({
    sessionCache: cache,
    activeFileId: 'a::1::2',
    status: 'ready',
    ...runState({ appModel: { ...emptyAppModel(), app: { id: 'A', name: 'A' } as any } }),
  });
  const { result } = renderHook(() => useIngest({ makeClient: () => makeFakeClient([]) as any }));
  act(() => result.current.compareWithAnotherRun());

  expect(cache.has('a::1::2')).toBe(true);
  expect(store.getState().compareSeed).toEqual({ id: 'a::1::2', label: expect.any(String) });
  expect(store.getState().status).toBe('idle');
});

test('compareWithAnotherRun stays on the dashboard when the open run has no app to snapshot', () => {
  const cache = new Map<string, SerializedRun>();
  store.setState({ sessionCache: cache, activeFileId: 'a::1::2', status: 'ready', compareSeed: null });
  const { result } = renderHook(() => useIngest({ makeClient: () => makeFakeClient([]) as any }));
  act(() => result.current.compareWithAnotherRun());

  expect(cache.has('a::1::2')).toBe(false);
  expect(store.getState().compareSeed).toBeNull();
  expect(store.getState().status).toBe('ready');
  expect(store.getState().activeFileId).toBe('a::1::2');
});

test('startCompareLoad reuses a cached baseline: only the candidate is parsed, and the baseline is never re-snapshotted', async () => {
  const startParse = vi.fn();
  const client = makeFakeClient(['B']);
  const cache = new RecordingMap<string, SerializedRun>();
  cache.set('a::1::2', runSnapshot('A'));
  cache.sets = [];
  store.setState({ sessionCache: cache });
  const { result } = renderHook(() =>
    useIngest({ makeClient: () => ({ ...client, startParse: (f: File, h: any) => { startParse(); client.startParse(f, h); } }) as any }),
  );
  await act(async () => {
    result.current.startCompareLoad({ kind: 'cached', id: 'a::1::2', label: 'a.log' }, fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });

  expect(startParse).toHaveBeenCalledTimes(1);
  expect(cache.sets.filter(([k]) => k === 'a::1::2')).toHaveLength(0);
  expect(store.getState().comparison).toEqual({ active: true, baselineId: 'a::1::2', candidateId: 'b::3::4' });
});

test('startCompareLoad keeps the compare seed when the candidate fails, and clears it once the comparison opens', async () => {
  const seed = { id: 'a::1::2', label: 'a.log' };
  const cache = new Map<string, SerializedRun>([['a::1::2', runSnapshot('A')]]);
  const failing = { ...makeFakeClient([]), startParse: (_f: File, h: any) => h.onError?.(new Error('bad log')) };
  store.setState({ sessionCache: cache, compareSeed: seed });
  const failed = renderHook(() => useIngest({ makeClient: () => failing as any }));
  await act(async () => {
    failed.result.current.startCompareLoad({ kind: 'cached', ...seed }, fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(store.getState().compareLoad).toBeNull();
  expect(store.getState().comparison.active).toBe(false);
  expect(store.getState().compareSeed).toEqual(seed);

  const ok = renderHook(() => useIngest({ makeClient: () => makeFakeClient(['B']) as any }));
  await act(async () => {
    ok.result.current.startCompareLoad({ kind: 'cached', ...seed }, fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(store.getState().comparison.active).toBe(true);
  expect(store.getState().compareSeed).toBeNull();
});

test('startCompareLoad reports a cached baseline that is no longer loaded instead of comparing', async () => {
  const { result } = renderHook(() => useIngest({ makeClient: () => makeFakeClient(['B']) as any }));
  await act(async () => {
    result.current.startCompareLoad({ kind: 'cached', id: 'gone::1::2', label: 'a.log' }, fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(store.getState().errorMessage).toMatch(/^Baseline: this run is no longer loaded/);
  expect(store.getState().comparison.active).toBe(false);
});

test('drillIntoRun restores the drilled run skipped-line count into the store', async () => {
  const client = {
    ...makeFakeClient(['A', 'B']),
    startParse: vi.fn()
      .mockImplementationOnce((_f: File, h: any) => { h.onApp?.({ id: 'A', name: 'A' }); h.onDone?.({ skippedLines: 4 }); })
      .mockImplementationOnce((_f: File, h: any) => { h.onApp?.({ id: 'B', name: 'B' }); h.onDone?.({ skippedLines: 0 }); }),
  };
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  await act(async () => {
    result.current.startCompareLoad(fileSource('a::1::2', 'a.log'), fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  act(() => result.current.drillIntoRun('a::1::2'));
  expect(selectAppModel(store.getState()).skippedLines).toBe(4);
  act(() => result.current.drillIntoRun('b::3::4'));
  expect(selectAppModel(store.getState()).skippedLines).toBe(0);
});

test('pickRecent restores the picked run skipped-line count, not the previous run value', async () => {
  vi.spyOn(recentFiles, 'touch').mockResolvedValue(undefined as any);
  store.setState({
    sessionCache: new Map([['a::1::2', runSnapshot('A', 4)]]),
    activeFileId: 'b::3::4',
    ...runState({ appModel: { ...emptyAppModel(), skippedLines: 9 } }),
  });
  const { result } = renderHook(() => useIngest());
  await act(async () => { await result.current.pickRecent('a::1::2'); });
  expect(selectAppModel(store.getState()).skippedLines).toBe(4);
});

test('restoring a run whose model counted no skipped lines reads zero', () => {
  store.setState({ sessionCache: new Map([['a::1::2', runSnapshot('A')]]), ...runState({ appModel: { ...emptyAppModel(), skippedLines: 9 } }) });
  const { result } = renderHook(() => useIngest());
  act(() => result.current.drillIntoRun('a::1::2'));
  expect(selectAppModel(store.getState()).skippedLines).toBe(0);
});

test.each([
  [{ code: 'archive-too-large' }, /^Baseline: This event log is over the 1 GiB download limit\./],
  [{ code: 'upstream-unreachable' }, /^Baseline: .*download was interrupted/],
  [{ code: 'invalid-event-log', message: 'The zip archive contains no event log.' }, /^Baseline: .*The zip archive contains no event log\.$/],
])('a History Server failure in a compare slot says what went wrong: %o', async (error, expected) => {
  const client = { ...makeFakeClient([]), startParseFromUrl: (_r: any, h: any) => h.onError({ type: 'error', source: 'shs', ...error }) };
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  const source: RunSource = {
    kind: 'url', id: 'application_1_1', label: 'application_1_1',
    request: { baseUrl: 'http://shs.example:18080/', appId: 'application_1_1', attemptId: null },
  };
  await act(async () => {
    result.current.startCompareLoad(source, fileSource('b::3::4', 'b.log'));
    await Promise.resolve();
  });
  expect(store.getState().errorMessage).toMatch(expected);
});

test('a failed load on a drilled-into run keeps the way back to the paused comparison', () => {
  store.setState({ sessionCache: new Map([['a::1::2', runSnapshot('A')], ['b::3::4', runSnapshot('B')]]) });
  store.getState().openComparison('a::1::2', 'b::3::4');
  const client = { ...makeFakeClient([]), startParse: (_f: File, h: any) => h.onError({ type: 'error', message: 'Not a Spark event log' }) };
  const { result } = renderHook(() => useIngest({ makeClient: () => client as any }));
  act(() => result.current.drillIntoRun('a::1::2'));

  act(() => result.current.startLoad(new File(['plain text'], 'notes.txt')));

  expect(selectAppModel(store.getState()).app?.name).toBe('A');
  expect(store.getState().comparison).toEqual({ active: false, baselineId: 'a::1::2', candidateId: 'b::3::4' });
});
