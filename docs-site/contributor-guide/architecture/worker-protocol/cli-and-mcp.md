# CLI and MCP server

The headless analysis CLI and the MCP server, which run the same parser and detectors outside the browser.

## Headless analysis CLI

`packages/cli/bin/sparkforensics-analyze.mjs` runs the same parser + detector contracts outside the
browser, for CI. It accepts a single event-log file or a rolling-log
directory, drives `runParse`/`runParseFiles` (`packages/core/src/parser-worker.ts`) with a
Node-only File-like shim (`nodeFileFromPath` in `packages/core/src/cli/collect-run.ts`), and writes the exact
`buildEvidenceReport` JSON schema (see [Evidence report](./evidence-report.md)): one format, not a second.
The shim reads each requested slice with a positioned `readSync`, so a local log is never
loaded whole and has no 2 GiB size limit; `collectRun` closes every descriptor it opened once
parsing settles, on success and on error.
With `--baseline` and a local candidate, `collectRunPair` (`packages/core/src/cli/collect-run-pair.ts`)
parses the smaller of the two logs on a worker thread (`collect-run-worker.js`) while the main thread
parses the other, then posts the finished model back by structured clone, so a pair takes about as
long as its bigger log. A thread start and the clone cost about 150 ms, so the worker is used only
when the smaller log is expected to hold at least `MIN_OFFLOAD_PARSE_BYTES` of event text (its size
on disk, times 8 for a compressed log); below that both logs parse on the main thread, baseline
first. A worker that cannot start, runs out of memory or returns a model it cannot clone falls back
to parsing on the main thread; a log the parser rejects fails with the same message either way.
Both models are resident at once, so peak memory is the sum of both parses.
Alternatively, `--shs-base-url <url> --app-id <id> [--attempt-id <id>]` fetches
the run from a Spark History Server instead (mutually exclusive with the
positional file/directory argument), calling `resolveFromShs`
(`packages/core/src/shs-load.ts`, shared with the MCP server's SHS source path below) directly;
no dependency on the `packages/server` package. The three flags are checked first with
`validateShsRequest` (`packages/core/src/shs-request.js`), and a malformed one is a usage
error (exit `2`) before any fetch. A failed SHS fetch reports its message
to `stderr` and exits `4`, same as a candidate file that can't be parsed.
`--app-id` repeats: two or more values with one `--shs-base-url` run the several-candidates
mode (`runMultiLog`), each candidate resolved through `resolveFromShs`; `--app-id <id>:<attempt>`
names an attempt per application, and `--attempt-id` is for a single `--app-id` only.
The baseline has the same three flags (`--baseline-shs-base-url`, `--baseline-app-id`,
`--baseline-attempt-id`), validated with the same `validateShsRequest`, mutually exclusive
with `--baseline <path>`, and resolved with `resolveFromShs` too; a failed baseline fetch exits `5`.
Every History Server request in the CLI and MCP server goes through one `fetch` built by `buildShsFetch`
(`packages/core/src/shs-auth.ts`) from `--shs-header`, `--shs-header-env`, `--shs-bearer-env`, `--shs-basic-env` and `--shs-ca-file` (the baseline has
`--baseline-shs-*` twins), or in the MCP server from `SPARKFORENSICS_SHS_*` through `shsFetchFromEnv`, which
limits credentials to the default server's origin. A CA routes the request through `node:https`; redirects are never followed.
A History Server run and a local log load concurrently (CPU-bound local pairs use `collectRunPair`).

The CLI's JSON is one envelope, `{ schemaVersion, run, comparison?, budgets }`, built by
`cliEnvelope()` in `packages/core/src/cli-envelope.ts` for a single run, a run against a
baseline and each NDJSON line. `packages/cli/schema/cli-envelope.schema.json` describes it
and the CLI tests validate every JSON mode against it, so a change to the envelope's keys
bumps `CLI_ENVELOPE_SCHEMA_VERSION` and the schema together.

Regression budgets beyond the `--max-regression-pct` pair come from repeated
`--regression-budget <metric>:<pct>` flags and a `--budgets` file, parsed in
`packages/core/src/cli/regression-budgets.ts` and passed to `evaluateBudgets()`
as `regressionBudgets`; `--max-regression-pct` is one more budget, and a metric
budgeted twice is a usage error. Per-stage budgets (`--stage-regression-budget`,
`--stage-quality`; `stageRegressionBudgets` and `stageQualities` on MCP) read the aligner's
`stagePairs` through `checkStageRegression` in `cli/budgets.ts` and never match stages
themselves; `parseStageRegressionBudgetFlag` refuses the neutral `inputBytes` and
`outputBytes`. With two or more positional candidates (or
`--format ndjson`), the CLI's `runMultiLog` parses and analyzes the baseline once,
then evaluates each candidate in turn and writes one NDJSON line per candidate
(`log`, `status`, `exitCode`, `error`, `schemaVersion`, `run`, `comparison`, `budgets`). A
candidate that can't be read or parsed gets a `status: "error"` line with
`exitCode` `4` (`6` for an internal failure on that candidate); the exit code is
the worst line (`6` > `5` > `4` > `1` > `3` > `0`, `EXIT_SEVERITY`). A baseline
that can't be read exits `5` with no lines. Under
`--redact`, `log` and the `stderr` prefixes are `candidate-<n>` (1-based argument
position) and an error line's message is generic, so no candidate path, which
usually carries the app id, reaches the output. In both modes `--redact` also
swaps the `stderr` text of a baseline or candidate failure (SHS fetch included)
for `redactedFailure`'s role-only message.

Optional CLI-flag budgets (`--max-runtime <ms>`, `--max-spill <gb>`,
`--max-skew <ratio>`, `--max-failed-task-rate <pct>`, `--min-efficiency <pct>`)
are evaluated in `packages/core/src/cli/budgets.ts` against the run's stages and
`computeEfficiencyModel`, not the finding catalog, whose reporting floors would hide a
violating stage; there is no second rule engine.
`--min-efficiency` compares `100 - wastagePct` (busy core time, the complement of
the dashboard's Unused core time) and says so in its detail ("Busy core time 26% below
budget 90%."); it is not the Scorecard's Efficiency tile (`stagesActive / total`). A budget
whose required evidence is missing (e.g. the run never emitted
`ApplicationEnd`, or has no usable per-task `runAggregates`) is reported as
inconclusive (`stderr` warning) rather than silently passing, and gets its own
exit code distinct from both pass and violation. Exit codes: `0` pass, `1`
a budget was violated (a configured one or the always-on `no-failed-jobs`), `2` a usage error (unknown or value-less
flag, unknown `--regression-metric` key, an unreadable or invalid `--thresholds`
or `--budgets` file, an `--out` whose folder is missing or that names a folder), `3` no violations but at least one budget was inconclusive,
`4` the candidate could not be read or parsed (or its SHS fetch failed), `5` the
baseline could not be read or parsed, `6` an internal error (an unhandled
failure, a failed `--export-html` export). `main` catches anything unhandled and
exits `6` rather than letting Node exit `1`, which would read as a violation.
When several apply the worst wins: `6`, `5`, `4`, `1`, `3`, `0`; a violation
always wins over an inconclusive result in the same run (exit `1`, not `3`).
`evaluateBudgets()` always adds a `no-failed-jobs` result, a violation when
`summarizeRunOutcome` counts a failed job, so such a run exits `1` even with no
budget flags. It also always adds an inconclusive `run-complete` result
when the catalog has an `incompleteRun` finding, so a run with no
`ApplicationEnd` exits `3` even with no budget flags. It adds a
`parse-incomplete` inconclusive result the same way when `appModel.skippedLines`
or the comparison's `baselineSkippedLines` is above `0`, and its detail names
which run lost lines. With `--baseline`, the
absolute budgets and the `no-failed-jobs` and `run-complete` checks apply to the candidate run; the MCP
`evaluate_budgets` tool below uses the same function with the same roles.

## MCP server

The tools come from one typed table, `mcpToolEntries()` in `packages/core/src/mcp-tool-table.ts`.
Each entry has a `name`, a `description`, an `inputSchema`, an `outputSchema` (the zod shape of
a successful call's `structuredContent`, registered as a loose object so an extra key is allowed),
a `handler`, and `cli`: either `{ twin }` naming the CLI command or flag mode that gives the same
data, or `{ none }` giving the reason there is no twin. `createMcpServer()` in
`packages/core/src/mcp-server-factory.ts` registers every entry, and no tool exists outside the table. To add a tool, add an entry with a CLI
twin or a stated reason and an `outputSchema`, and list the tool in `docs-site/user-guide/mcp-tools.md`;
`packages/core/test/mcp-tool-table.test.js` fails an entry with no `cli` decision, and calls every
tool, which checks the `structuredContent` against its `outputSchema`.

`createMcpServer()` registers these tools:
`list_runs` (candidate runs in a local directory or on a Spark History Server, to
pick one before diagnosing it), `diagnose_run` (thresholded findings + remediation text), `get_run_summary`
(app/stage/job/sql counts and duration, no findings), `compare_runs`
(the comparison verdict from `comparisonVerdict` in `packages/core/src/comparison-verdict.ts`,
the dashboard comparison page's own headline, plus categorized findings delta + metric deltas
between two runs; `CompareRunsResult.jobOutcomes` carries each run's failed jobs and incomplete
flag for it),
`evaluate_budgets` (pass/fail budget thresholds against one run, optionally
with a second run for regression/fail-on-introduced budgets: the MCP side
of the CLI's `evaluateBudgets()` gating), `get_finding_evidence` (raw
evidence bundle for one finding, for drill-down after `diagnose_run`),
`get_finding_documentation` (detection/tuning reference docs for one
finding type, independent of any run), and `get_reference_doc` (a full
tuning-reference chapter or bottleneck page by doc anchor, e.g. `#joins`). `list_detectors` (the detector catalog, no run needed; the CLI's `detectors` subcommand prints the same
records from `buildDetectorCatalog()` in `packages/core/src/detector-listing.ts`). None
re-implement detector logic: `list_runs` lists candidates
(`packages/core/src/list-runs.ts`), and the rest repackage
`analyzeRun`/`buildEvidenceReport`/`compareRuns`/`evaluateBudgets`
from `packages/core/src/mcp-tools.ts`, which resolves a `source` (event-log `path`, or an SHS
`shsBaseUrl`/`appId`/`attemptId` triple) into a cached `AnalyzedRun`. The SHS
source path calls `resolveFromShs` (`packages/core/src/shs-load.ts`, also used directly by
the CLI's `--shs-base-url` mode above). With no attempt id it first asks
`/api/v1/applications/<appId>` for the attempts and throws `ShsAttemptsError` (attempt ids
listed; each surface appends its own argument hint) when there are several, before any
download. It reuses two extractions shared
with the browser ingestion flow: `fetchShsEventLog` (`packages/core/src/proxy.js`, the
same upstream fetch the local server's `/shs-proxy` route uses) fetches the zip, and
`decodeShsArchive` (`packages/core/src/shs-fetch.ts`, re-exported from
`parser-worker.ts`'s barrel) streams it through the parser as worker messages, which
`collectViaDispatch` assembles into an `AppModel`. `runParseFromUrl` calls the same
`decodeShsArchive` after fetching through the proxy.

`get_stage`, `get_failed_tasks` and `get_sql_plan` read one stage, its failed tasks and one SQL
plan from the cached run's model. `packages/core/src/run-detail.ts` builds them: the parser
caps the task samples, and every other list is cut in `run-detail.ts` (the plan at `maxNodes`)
with the rest counted. Under `redact`
they read the model that `redactRunModel` returns, so they pseudonymize the same fields as
`diagnose_run`.

Two transports connect to that one factory: `packages/mcp/bin/sparkforensics-mcp.mjs` (stdio, for
local MCP clients) and `packages/server/index.js`'s `/mcp` route (streamable HTTP, for
the local server). The run cache (`packages/core/src/mcp-tools.ts`) is a module-level LRU
(cap 8 and 15-minute idle TTL by default, overridable via `SPARKFORENSICS_MCP_CACHE_CAP`
and `SPARKFORENSICS_MCP_CACHE_TTL_MS`, lazily swept on access) keyed by resolved source
(path plus mtime, ctime and size, or for a rolling-log directory the file count, newest mtime and
ctime and total size of the files inside it, since Spark appends to the live part in place and leaves the
directory's own stat alone; or SHS baseUrl+appId+attemptId), so a client mints a `runId` once
via `resolveOrCreateRun` and reuses it across subsequent tool calls instead of
re-parsing.

`compare_runs` also caches each built comparison (cap 16, LRU) in `mcp-tools.ts`, keyed by both
`runId`s, thresholds, `redact`, `normalizePath` and the `stagePairs` view. An entry is dropped
with either of its runs, and is only stored while both runs are still cached when the build finishes.
Each call gets a copy of the cached output, so a caller cannot change what the next one is served.
`runOutputBlocks()` memoizes the `metrics` block per run model,
thresholds and `redact`, so a repeated `diagnose_run` skips `computeRunMetrics`.

`intent` (CLI `--intent`, `diagnose_run`'s `intent`) is an option of `buildEvidenceReport()`, so both
surfaces read one result. It orders `findings` and `recommendations` by `intentSavings()` and adds each
row's `intentNote` (`intent.ts`) before the findings filter applies, so `maxFindings` keeps the rows
that matter to the intent. The report cache holds the report without it. The dashboard reads the same
figures, ranking and guards from `RunInterpretation.intent`, which `interpretRun` computes for both intents, so
the export bundle needs no core module for it.

`diagnose_run`'s `view`, `minBand` and `maxFindings` live in `diagnoseRun()`
(`mcp-tools.ts`), not in the report builder: the CLI report has one shape. `minBand` and
`maxFindings` are part of `FindingsFilter`, so the Markdown findings follow them, and
`buildEvidenceReport()` returns `findingsMatched`, the rows before `maxFindings`, for
`findingsOmitted`. `toFindingsFilter()` sets `minBand: 'warning'` when neither `impactBand`
nor `minBand` is given, so the CLI and `diagnose_run` list critical and warning findings only;
`buildEvidenceReport()` also returns `notesHidden`, the info rows that default dropped and every
other filter kept, which the CLI JSON, `diagnose_run` and the Markdown header report. A call
without a filter (the dashboard's evidence export) lists every row. The `compact` view maps each `FindingRow` through `compactFindingRow()`
and leaves out `cleanChecks`, `notRunChecks`, `metrics.stages` and `effectiveConf` (`include`
adds the last two back, and `confKeys` adds `effectiveConf`). Its verdict steps name their lead
by `leadFindingId` only. In the `full` view each step gets its lead row as `leadFinding` from the
unfiltered report, which is cached, so a limit never hides it. The factory's
`diagnose_run` handler defaults `view` to `compact`; `diagnoseRun()` itself defaults to
`full`. With `format: 'md'` the handler returns `diagnoseHeadline()` plus the `markdown`
as `structuredContent`.

The handler pages a JSON answer with `paginateDiagnose()` (`diagnose-pagination.ts`) after
`diagnoseRun()` builds it. Rows are cut by JSON length. The cursor is stateless: it holds the
offset, the page and a hash of the run and its rows, so one from other filters, `view` or
`redact` is refused with `invalid-cursor`. `get_finding_evidence` resolves its run through
`resolveFindingEvidence()`: a cached `runId`, else `resolveOrCreateRun()` on the `source`.

### One output builder for the CLI and MCP

Neither surface lists the fields of a run or a comparison by hand. The CLI's
JSON and the MCP tools call the same core functions:

- `buildComparisonOutput()` in `packages/core/src/comparison-output.ts` diffs the
  two runs, applies `--redact`/`redact` itself (so no surface can budget or
  report an unredacted comparison by skipping it), and returns the redacted
  `CompareRunsResult` for the budget checks and the Markdown renderer, plus
  `comparisonOutput()`'s projection: `verdict`, `confidence`, `reason`,
  `matchedCoverage`, `runtimeCoverage`, `metrics`, `findings`, and the
  comparison block `comparisonSchemaVersion`, `stagePairs`, `unmatched`,
  `replanned`, `bookkeepingStageIds`, `executionAlignment` (built by the aligner, see
  [Run comparison internals](../state-and-history/run-comparison-internals.md)).
  `comparisonOutput()` takes a `view`: `full` (the CLI) carries every field,
  `summary` (MCP's default) leaves out `stagePairs`, which `compare_runs` adds
  back for `include: ['stagePairs']`.
  `buildComparisonOutput()` also takes `normalizePath`, the CLI's repeatable
  `--normalize-path` and `compare_runs`' `normalizePath`: it reaches
  `compareRuns` the way `thresholds` reaches `analyze()` and stays out of the run
  cache key, because it only affects the comparison. The CLI validates the
  patterns before any log is parsed (exit 2) and MCP before any run is resolved.
  The same holds for `ignoreConf` (`--ignore-conf`), `noiseBand`
  (`--noise-band-pct`) and `caveatThresholds` (`--executor-ratio`,
  `--unmatched-stages-pct`, `--task-count-change-pct`), which `compareRuns` reads: `comparability.ts` builds the
  `comparability` block once from the two snapshots, the aligner's result and the
  metric rows, and `comparisonOutput()` projects it, so the CLI, MCP and the
  dashboard report the same block.
  That projection is the CLI's
  `comparison` object and the shared part of `compare_runs`.
- `runOutputBlocks()` in `packages/core/src/run-output.ts` builds the report's
  `metrics` and `effectiveConf` blocks, redacted from the redacted run, for both
  the CLI report and `diagnose_run`, which also returns the report's `writeTargets`.
  It also returns the `app` block (`id` and `attemptId`, from `run-identity.ts`) and
  the `generator` block when the surface passes one. Core does not know its host, so
  the CLI, the MCP bin and the local server supply their package name, version and
  core build id (`coreBuildId`). `createMcpServer({ generator })` reports that
  version in the MCP handshake and passes the block to `diagnose_run` and
  `compare_runs`. A server built without one reports version `0.0.0`.
- `comparisonOutput()` carries the same `generator` block and a `baselineApp` and
  `candidateApp` block, read from each run's `app` by `compareRuns`, and
  `baselineSkippedLines`, the baseline's skipped log line count. Each findings
  row has `stageLabels` and each `stagePairs` row a `stageLabel`, the stage names through `stageDisplayLabel()` in
  `packages/core/src/stage-label.ts`, which reduces every path in a stage name to
  its last segment. It is display only: `normalizeStageName` stays the stage
  identity, so pairing does not move.

Neither surface wraps the other: MCP handlers hold a run cache and report errors
by code, while the CLI maps failures to exit codes and owns stdout. Adding a field
to the projection adds it to both. `packages/cli/test/parity.test.js` runs the CLI's
`main()` and the MCP tools through an in-memory client on public corpus logs,
flattens both outputs and diffs their key sets and values. The differences that
stay (the MCP run handles, the CLI's `schemaVersion`)
are in a commented allowlist in that file, and an entry that explains no
difference fails the test.

Every tool failure comes back as `{isError: true, content: [...],
structuredContent: {code}}`, never an HTTP-status-shaped error. `code` is one of
`MCP_ERROR_CODES` (`packages/core/src/mcp-error.ts`), and `mcpError` accepts only
those, so a new code is one edit there and a row in the user guide's list. A caller
mistake is `invalid-argument`, which a retry cannot fix. A worker or proxy code
outside the list reports `access-or-upstream-failure`, as does an error without a code
and a file-system error in a documentation tool. A file-system error on an event log
(`EACCES`, `EISDIR`) reports `invalid-event-log`, mapped by `toolErrorResult`. An
SHS archive over the `SPARKFORENSICS_MAX_ARCHIVE_BYTES` byte cap (default 1 GiB) is
`archive-too-large`, because the MCP path buffers the whole archive in memory,
unlike the streaming `/shs-proxy` route. A stalled SHS archive body fails as
`upstream-unreachable` after `SPARKFORENSICS_SHS_TIMEOUT_MS` (default 30 s) without
data.

`scripts/vendor-core.mjs` (shared by `packages/cli`, `packages/mcp`, and
`packages/server`'s `prepack` scripts) vendors `packages/core/src/` wholesale
into each package's own `vendor-core/` at pack time, pre-stripping TypeScript
to plain `.js` (Node's native TS stripping refuses to run on `.ts` files
under `node_modules`, which is exactly where a published `vendor-core/`
lands). Each package's bin loads `packages/core/src/node.ts`, the one module that
exports every core name the CLI and MCP bins use, through `load-node-core.js` and
`packages/core/src/load-vendored.js`: from `vendor-core/` if present, else from
the real `packages/core/src/` sibling loaded as `.ts` directly. In a monorepo
checkout a leftover `vendor-core/` is used only while its `core-source-hash.txt`
(written by `vendor-core.mjs`) matches `packages/core/src`; otherwise the bin warns
on stderr and loads `packages/core/src` (`packages/server/index.js` mirrors
`resolveStaticRoot`'s `public/`-vs-`../dist` pattern for this same
fallback).

`packages/cli`, `packages/mcp` and `packages/server` run `scripts/bundle-third-party.mjs` right
after `vendor-core.mjs`, so their tarballs declare no runtime `dependencies`.
It bundles every bare specifier the vendored files import (`zod`, the MCP SDK)
into `vendor-core/third-party/` with esbuild, one entry per specifier so the
bundles share one copy of common code, and rewrites those imports to relative
paths. It also writes `THIRD-PARTY-LICENSES.txt` from the bundled
inputs. A bin imports third-party code only through `packages/core/src/`
(the MCP bin takes `StdioServerTransport` from `mcp-server-factory.ts`, the
server takes `StreamableHTTPServerTransport` from `mcp-http-transport.ts`), and
the bundled packages are `devDependencies` of the package. The pack tests install
each tarball alone and fail when an import is left unresolved.

A bundled package must run on the published `engines` (Node 18): the root
`overrides` holds `@hono/node-server` (an MCP SDK dependency) on 1.x, because
2.x needs Node 20 and no longer sets `globalThis.crypto`, which the SDK's
HTTP transport uses. The `node18` CI job runs the packed bins on Node 18.

`packages/analyze` and `packages/sparkforensics` pin `sparkforensics-cli` to an
exact version, and `tests/alias-packages.test.js` fails on a range.
`changeset version` keeps the pin exact and moves it with each cli release.
