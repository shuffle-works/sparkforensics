# Architecture overview

## Core invariant

Task data must never live on the main thread. A Spark job can emit millions of
`SparkListenerTaskEnd` events (240 MB+ of metrics); parsing them on the UI thread
freezes Chrome. The design below enforces that in both deploy modes: the static
zero-backend app, and the optional local-server mode in `packages/server/`, which also
proxies Spark History Server fetches to sidestep CORS.

## Two actors

### Main thread

Owns the DOM (React) and the run on screen, an `AnalyzedRun` whose summary `AppModel`
(jobs, stages, sql, executors, no raw tasks) sits beside its findings and interpretation,
held in a Zustand store (`src/store/store.ts`).

`src/store/useIngest.ts` is the composition root. It owns the ingest client's
lifecycle (`createIngestClient`, from `@sparkforensics/core/analysis`) and wires
`model-assembler.ts`'s `createModelCallbacks` (worker message → `AppModel`)
into a model the load owns: `onProgress` → `parse`; `onDone` → `analyzeRun`
(`analyzed-run.ts`: the evidence ledger from the final normalized model plus its
`skippedLines`, the detectors, the config audit and the interpretation), then
`installRun` puts the run in the store and the flagged stages' task data is prefetched.

`src/App.tsx` routes on store state: a two-run compare load, the plan-graph
route and the run comparison take precedence; otherwise idle/error →
`CompareLanding` (one or two `DropZone`s), parsing → a live progress readout
(an SHS parse keeps its intake form instead), ready → the lazy-loaded
`Dashboard`. While a log parses, `App.tsx` starts loading the `Dashboard`
chunk and every `REGISTRY` widget chunk (`src/lib/warm-lazy.ts`), so no
Suspense fallback shows once parsing finishes: a fallback keeps its content off
screen for at least 300 ms. `src/view/Dashboard.tsx` renders widgets from
`src/view/detector-registry.tsx`'s `REGISTRY` (see
[Widget rendering](./widget-rendering.md)).

### Worker (Web Worker, `packages/core`)

Owns the file and `taskStore: Map<stageId, Float64Array>`, keyed by 8-field
stride
`[duration, gcTime, memSpilled, diskSpilled, shuffleRead, shuffleWrite, launchTime, finishTime]`.
Six modules, one of them the rolling-log helper:

- `packages/core/src/stage-quantiles.ts`, a pure leaf, exporting `finalizeStage`,
  `computeFieldQuantiles`, `computeDurationQuantiles`, `classifySpill`,
  `FIELDS`, and `TASK_FIELD_NAMES` for the task-field packed-array layout.
- `packages/core/src/event-handlers.ts`, holding `processEvent` and the per-event handler
  functions, `accumulateTask`, `createState`, `dispatchLine`,
  `buildChunkDecoder`, `emitParseCompletion`, `collectStageExecutorMetrics`,
  `collectLateSpeculationWaste`.
- `packages/core/src/shs-fetch.ts`, the SHS zip-fetch/decompress path:
  `runParseFromUrl`, `decodeShsArchive`, `parseZipArchive`, `sniffCodec`.
- `packages/core/src/rolling-log-reassembly.ts`, import-free on purpose so the
  main-thread `useLogIntake` can use it: `naturalCompare`,
  `reassembleRollingEntries`.
- `packages/core/src/zip-archive.ts`, the random-access zip reader both zip paths use:
  `isZip`, `listZipEntries`, `streamZipEntry`.
- `packages/core/src/parser-worker.ts`, a thin entrypoint (`streamFile`,
  `runParse`, `runParseFiles`, the `isWorker`/`self.onmessage` bus) that
  re-exports the public parts of `event-handlers.ts`, `stage-quantiles.ts`,
  `shs-fetch.ts` and `rolling-log-reassembly.ts`. It is the only piece needing the File/Blob streaming API.

Dropped zstd files also run a nested decompress worker, `packages/core/src/zstd-worker.ts`,
driven from the parse worker by `packages/core/src/zstd-worker-client.ts` (see
[Decompress worker](./worker-protocol.md#decompress-worker)).

## Streaming

The worker reads the `File` in 512 KB slices (smaller for small files, so
every file gets at least 100 progress steps) via `file.slice(...).arrayBuffer()`,
decodes each decompressed chunk with one streaming `TextDecoder`, splits on
`\n`, JSON-parses and dispatches per event type. Quantiles (P50/P95/max) and spill classification (`skew | volume |
unclassified`) are computed at `SparkListenerStageCompleted` time, before posting
the stage's `{ type: 'stage' }` message to main.

Every `SparkListenerTaskEnd` carries `Task Executor Metrics` (Spark 3.0+); the
parser folds them into a per-executor maximum posted in
`runAggregates.executorPeakMetrics`, skipping all-zero rows (local mode, and any task that ended between two
heartbeats, since Spark samples the metrics at the executor heartbeat). When
`spark.eventLog.logStageExecutorMetrics=true` (default `false`),
`SparkListenerStageExecutorMetrics` events also populate
`stage.executorMetrics: Map<execId, {...}>` with the 23 raw peak-memory/GC
fields verbatim (camelCased), consumed by the `memoryUtilization` detector's
heap band, which takes the larger of the two sources (see [Memory Utilization](./board-widgets/caching-and-memory.md)).

These events can arrive *after* `SparkListenerStageCompleted` for the same
stage, so the per-stage `stage` message posted at completion time
never carries them. Instead, `collectStageExecutorMetrics(state)` walks every
stage once more just before `done`, and the worker re-posts a single
`stageExecutorMetrics` message (`Map<stageId, Map<execId, metrics>>`, empty
when the log has no such data). Main-thread consumers get every stage's
metrics without a per-stage race.

A TaskEnd that arrives after its stage's StageCompleted is otherwise dropped,
since the finalized stage already posted its stats. The exception is the
losing copy of a speculative race: Spark kills it only once the stage
finishes ("Stage cancelled: Stage finished"), so its TaskEnd is normally late.
`accumulateTask` adds its time to the stage's `speculationWasteMs` and
`speculationWastedAttempts` and nothing else. Only a speculative copy counts:
a late original that a speculative winner beat (kept for that purpose) adds
to `lateAttemptWork` only. `collectLateSpeculationWaste(state)` re-posts
the updated totals of those stages once, just before `done`, as a
`stageSpeculationWaste` message (`Map<stageId, { speculationWasteMs,
speculationWastedAttempts }>`, empty when no speculative attempt ended late).
Any other late task of a failed attempt (a zombie or killed task) leaves the
stage's own figures alone and adds to its `lateAttemptWork`, which only the
CLI's `metrics` block reads; `collectLateAttemptWork(state)` re-posts it as a
`stageLateAttemptWork` message (`Map<stageId, StageAttemptTotals>`).
`emitParseCompletion` sends the speculation totals after `runAggregates`
(whole-run aggregates computed from `taskStore`) and before the final `app`
and `done` messages.

Compressed logs are decompressed as they stream. `sniffCodec` reads the leading magic bytes:
gzip (`1f 8b`), Zstandard (`28 b5 2f fd`, Spark's `spark.io.compression.codec=zstd`),
Spark's custom `LZ4Block` framing, or Spark's Snappy framing (`org.xerial.snappy`'s
`\x82SNAPPY\0` header, `spark.io.compression.codec=snappy`). Only a zip entry
falls back to its name's suffix (see [Zip archives](#zip-archives)). Both the
dropped-file path and the SHS-fetch path stream block-by-block (fflate `Gunzip` / fzstd `Decompress` / the LZ4Block decoder /
the Snappy block decoder) to keep one decompressed chunk live at a time.
In the browser, a dropped zstd file decompresses in a second worker while the
parse worker parses earlier output, with a three-slice window bounding what is
queued between them (see [Decompress worker](./worker-protocol.md#decompress-worker)).
The Node CLI/MCP paths (`collectRun` for local files, `shs-load.ts` for SHS
archives) swap fzstd for Node's native zlib zstd where the running Node has it
(22.15+/23.8+), through the `zstdDecoder` option of `runParse`/`decodeShsArchive`: `packages/core/src/cli/native-zstd.ts` decompresses one frame at a
time, since Node's own decoders stop after a stream's first frame and Spark
writes thousands of small ones. A frame declaring more than 64 MiB of content,
one still incomplete after 64 MiB compressed, a malformed one, or a truncated
tail goes to fzstd instead. Spark's frames declare no content size, so each
one's output is capped at 64 MiB as it decodes: past that, the inline decoder
hands the frame to fzstd and the threaded one streams it, pausing while 64 MiB
wait to be parsed. For local files (`nodeParseCodecs`, `createThreadedZstdDecoder`), frames of
64 KB or more compressed decompress on libuv's threadpool, up to 4 at a time,
while the main thread parses earlier output; `streamFile` awaits each `push`, and
chunks still arrive in stream order. SHS archives fetched from a
History Server keep the inline decoder (`nodeArchiveCodecs`).

Rolling `eventlog_v2_*` directories (Spark's multi-file event-log format,
`events_<index>_<appId>(.codec)` files plus a zero-byte `appstatus_*`
completion marker and, periodically, one `*.compact` merge file) are
reassembled into parse order by `reassembleRollingEntries(names)`: drop the
marker, drop every non-compact `events_*` file at or below the most recent
`.compact` file's index, sort the rest numerically, and throw if an index is missing. The zip path
(`parseZipArchive`) calls it on member names; for a dropped folder, `useLogIntake`
(and the CLI's `collectRun`) call it before handing the ordered files to
`runParseFiles`.

`runParseFiles` streams each file in the resulting order through the same
chunked codec dispatch as `runParse`, with a fresh decompressor per file, since
codecs never span a roll boundary. The NDJSON line-decoder is the exception: it
stays alive across all files, because nothing guarantees a roll boundary lands
on a line boundary.

## Zip archives

A History Server download is a zip, whether fetched by `runParseFromUrl` or
dropped as a file (the Spark UI's download link, or `GET
/api/v1/applications/<appId>/logs` saved to disk). Both go through
`parseZipArchive` (`packages/core/src/shs-fetch.ts`): `runParse` checks for the zip
signature before its codec dispatch, and `decodeShsArchive` wraps the
downloaded bytes in the same `slice()` interface a `File` has. The two differ
only in how they report failure (a plain `error` message for a dropped file,
`{ source: 'shs', code: 'invalid-event-log' }` for a fetch).

`packages/core/src/zip-archive.ts` reads the central directory from the archive's tail,
then streams one entry at a time through fflate's `UnzipInflate` in
`chunkSize` slices. A dropped file is read a slice at a time, and no
decompressed entry is ever held whole (the SHS fetch still buffers its
download before parsing). It avoids fflate's forward-scanning `Unzip` on
purpose: the History Server writes its zip with Java's `ZipOutputStream`, which leaves each local
header's sizes blank and appends a data descriptor, so `Unzip` would have to
find each entry's end by scanning compressed bytes for a signature, and it
would hand rolling parts over in archive order (`events_10` before
`events_2`). A single-file log is one entry at the root. A rolling log's
parts sit under an `eventlog_v2_<appId>/` directory entry and are matched by
base name. The zip must hold a single application attempt. Without an attempt
ID the History Server packs every attempt into one download (several root
entries, or several `eventlog_v2_` directories), and `parseZipArchive` rejects
that before parsing with the attempt count and a pointer to `GET
/api/v1/applications/<appId>/<attemptId>/logs`.

Each entry's bytes then go through the codec's streaming decoder, sniffed from
the entry's first bytes, with the entry name's suffix as fallback. One-shotting
the decompression of an entry (fzstd's `decompress()`, fflate's `gunzipSync()`)
would allocate its full declared content size as one ArrayBuffer, which fails
outright for a multi-GB event log. Decompressors are vendored under
`packages/core/src/vendor/` (`fflate.js`, `fzstd.js`) plus
`packages/core/src/lz4-block.ts` and `packages/core/src/snappy-block.ts`.
