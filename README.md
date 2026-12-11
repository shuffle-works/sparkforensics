# SparkForensics

[![CI](https://github.com/shuffle-works/sparkforensics/actions/workflows/ci.yml/badge.svg)](https://github.com/shuffle-works/sparkforensics/actions/workflows/ci.yml)
[![Coverage Status](https://coveralls.io/repos/github/shuffle-works/sparkforensics/badge.svg?branch=main)](https://coveralls.io/github/shuffle-works/sparkforensics?branch=main)
[![License: FSL-1.1-MIT](https://img.shields.io/badge/License-FSL--1.1--MIT-blue.svg)](LICENSE)

Your Spark job is slow. SparkForensics tells you why, and what to do about
it.

Drop a Spark event log in and get an evidence-backed breakdown of which
stages are slow, why, and how to fix them. Nothing installs on your
cluster and [nothing leaves your machine](https://shuffle-works.github.io/sparkforensics/docs/user-guide/what-stays-on-your-machine).

**[Try it now →](https://shuffle-works.github.io/sparkforensics/)** with your
own event log. No install, no account, no upload. Read the
[documentation](https://shuffle-works.github.io/sparkforensics/docs/) for a guided tour.

<a href=".github/assets/demo.mp4"><img src=".github/assets/demo.gif" alt="Demo: dropping a Spark event log into SparkForensics and browsing its findings" width="100%"></a>

Spark's own History Server gives you raw metrics. It won't tell you that
stage 14 spilled 40GB because of a skewed join key, or that cold start is
eating a third of the job. SparkForensics reads the same event logs and
turns them into findings.

## Why SparkForensics

- Your data stays on your machine. Drop a log file and read the
  dashboard; nothing is uploaded anywhere. The
  [privacy page](https://shuffle-works.github.io/sparkforensics/docs/user-guide/what-stays-on-your-machine)
  shows how to verify that yourself. Local-server mode adds a small
  Node companion that can also pull runs from a Spark History Server.
- Event logs are streamed and parsed off the main thread in a Web Worker,
  so a 240MB+ (or multi-GB) NDJSON log doesn't freeze the tab.
- The finding types cover skew, shuffle, spill, GC
  pressure, stragglers, cold start, cache/memory utilization, autoscaling
  churn, job/stage failures and partition sizing, plus a SQL Plan Advisor
  (duplicate subtrees, small files, broadcast sizing) and a config audit.
  Each has a page in the [detector catalog](https://shuffle-works.github.io/sparkforensics/docs/detectors/),
  and its thresholds are in the [detector table](https://shuffle-works.github.io/sparkforensics/docs/contributor-guide/architecture/detector-contract/threshold-tables#bottleneck-thresholds).
- Fix These First orders every finding by its estimated wall-clock impact,
  not severity alone, so the top row is the fix worth doing first.
- Run comparison (A/B) mode structurally matches stages across two
  runs of the same job and shows which stages regressed, rather than every
  difference.
- Every finding tracks what it could and couldn't confirm from the log, so
  you know when to trust a flag and when it's a hint worth checking
  manually.
- A headless CLI (`sparkforensics-analyze`) evaluates a
  run against budget thresholds (max runtime, skew, spill, failure rate...)
  and exits non-zero on violation, so a regression can fail a build. The run
  can come from a local event-log file/directory or, with `--shs-base-url`,
  fetched directly from a Spark History Server.
- An MCP server (`sparkforensics-mcp`) exposes tools for diagnosing,
  summarizing and comparing runs, so an LLM agent can investigate a run
  directly. The full tool list is in
  [MCP tools](https://shuffle-works.github.io/sparkforensics/docs/user-guide/mcp-tools).
- For running the analyze CLI automatically after every Spark job instead of
  by hand, see
  [sparkforensics-operator](https://github.com/shuffle-works/sparkforensics-operator),
  an Airflow operator that runs SparkForensics on a job's event log and acts
  on the result.

Unlike tools that need a cluster-side plugin or a running
server plus an LLM agent (Spark History Server MCP tools), SparkForensics
needs nothing on the cluster. The dashboard needs only the event log and a
browser tab. The CLI and MCP server need Node 18+.

## Get started

You need a Spark event log. Spark writes one per application when
`spark.eventLog.enabled=true`, to `spark.eventLog.dir`. You can also download
one from a History Server's UI or from `GET /api/v1/applications/<appId>/logs`.
Plain, gzip, zstd, LZ4 and Snappy logs, History Server `.zip` downloads and
`eventlog_v2_*` rolling folders all work.

No log yet? Use **Try a sample run** on the
[live demo](https://shuffle-works.github.io/sparkforensics/), or download the
[sample run](https://shuffle-works.github.io/sparkforensics/sample-runs/sample-run.ndjson.gz).

Run the dashboard locally:

```bash
npx sparkforensics-server
```

The [Getting started guide](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started#local-server-mode)
covers what it serves, the [live demo](https://shuffle-works.github.io/sparkforensics/)
alternative, and loading a run. To work on SparkForensics itself, see
[Development](#development).

For a one-shot check with no browser, the kind a CI pipeline can gate on:

```bash
npx -p sparkforensics-cli sparkforensics-analyze sample-run.ndjson.gz --max-runtime 3600000 --max-skew 3
```

The command prints a JSON report. Exit code `1` means a budget was breached,
not that the tool crashed. The command ships in the `sparkforensics-cli`
package. To install it once instead: `npm i -g sparkforensics-cli`, then run
`sparkforensics-analyze` directly.

See [Command-line reference](#command-line-reference) below for HTML export,
Spark History Server fetching, baseline comparisons, and redaction.
To run a detector check with your own threshold, see
[Tuning detector thresholds](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started/tuning-thresholds).

To let an LLM agent diagnose runs, start the MCP server. It speaks stdio:

```bash
npx sparkforensics-mcp
```

Add it to your MCP client's config, then ask the agent to diagnose a log by
path:

```json
{
  "mcpServers": {
    "sparkforensics": { "command": "npx", "args": ["sparkforensics-mcp"] }
  }
}
```

## Requirements and limits

- Spark 3.x to 4.x event logs.
- One application attempt per log. For an application that ran more than
  once, download one attempt.
- Chrome and Edge (Chromium) are supported. Firefox and Safari are best
  effort and untested.
- Event logging must be on (`spark.eventLog.enabled=true`).
- In the dashboard, fetching from a Spark History Server needs [local-server mode](#deploy-modes-and-server-configuration).
- RDD cache figures need `spark.eventLog.logBlockUpdates.enabled=true`.
- The dashboard needs only the event log and a browser tab. The CLI and MCP
  server need Node 18+ and nothing on the cluster.

## Command-line reference

Beyond the plain budget check in [Get started](#get-started), the same
`sparkforensics-analyze` CLI covers a few other jobs.

Write a self-contained HTML dashboard for the run in addition to the
JSON/Markdown report, viewable offline over `file://` with no server:

```bash
npx -p sparkforensics-cli sparkforensics-analyze path/to/eventlog --export-html path/to/output-dir
```

Fetch the run straight from a Spark History Server instead of a local file
(mutually exclusive with the positional path):

```bash
npx -p sparkforensics-cli sparkforensics-analyze --shs-base-url http://history-server:18080 --app-id application_1234_0001 --max-skew 3
```

Compare a candidate run against a baseline (A/B) and fail the build on a
regression or a newly introduced critical finding:

```bash
npx -p sparkforensics-cli sparkforensics-analyze path/to/candidate --baseline path/to/baseline --max-regression-pct 10 --fail-on-introduced critical
```

Several regression budgets in one call, and several candidates against one
baseline (NDJSON, one line per candidate; the baseline is parsed once):

```bash
npx -p sparkforensics-cli sparkforensics-analyze cand-1 cand-2 cand-3 --baseline base --regression-budget wallClock:10 --regression-budget gcTime:25
```

Compare against a baseline that lives on a Spark History Server, from a local
candidate or a History Server one, with `--baseline-shs-base-url`,
`--baseline-app-id` and `--baseline-attempt-id` (the baseline can be on a
different server):

```bash
npx -p sparkforensics-cli sparkforensics-analyze --shs-base-url http://history-server:18080 --app-id application_1234_0002 --baseline-shs-base-url http://history-server:18080 --baseline-app-id application_1234_0001 --max-regression-pct 10
```

Several candidates from one History Server take repeated `--app-id` values
(`--app-id <id>:<attempt>` names an attempt) and print NDJSON, one line each.

See [Several budgets and several candidates](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started/ci-and-automation.html#several-budgets-and-several-candidates)
for the `--budgets` file, the NDJSON line fields and the exit code rules.

List every finding type the detectors can report, without reading a log (the MCP
`list_detectors` tool returns the same records):

```bash
npx -p sparkforensics-cli sparkforensics-analyze detectors --format md
```

Redact the app id, the app name, host names, IP addresses and user names in URLs and
paths before sharing the output outside the environment that produced it. Other paths, table
names and SQL text stay as written; the
[CI guide](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started/ci-and-automation.html#what-redact-covers)
lists what `--redact` covers and what it does not:

```bash
npx -p sparkforensics-cli sparkforensics-analyze path/to/eventlog --redact
```

Narrow the output's `findings` array to certain impact bands, types, or a
stage (`recommendations`/`cleanChecks`/`notRunChecks` and the summary counts stay on the
full, unfiltered set):

```bash
npx -p sparkforensics-cli sparkforensics-analyze path/to/eventlog --impact critical,warning --type stageSlowness --stage 12
```

Other budget flags round out the checks: `--max-spill <gb>`,
`--max-failed-task-rate <pct>`, and `--min-efficiency <pct>` (busy core time:
the share of executor core time that ran tasks, 100 minus the dashboard's
Unused core time, not its Efficiency tile). `--attempt-id`
pairs with `--shs-base-url`/`--app-id` for a non-default attempt;
`--regression-metric` picks which metric `--max-regression-pct` checks
(default `wallClock`).

`--config-patch <platform>` adds the remediations' Spark properties as a
paste-ready patch for `spark-submit`, `glue` or `emr-serverless`
([Config patch](https://github.com/shuffle-works/sparkforensics/blob/main/docs-site/user-guide/getting-started/ci-and-automation.md#config-patch)).

`--conf-keys` and `--conf-redact-regex` shape the JSON
output's `effectiveConf` block, next to its `metrics` block (both in
[Getting started](https://github.com/shuffle-works/sparkforensics/blob/main/docs-site/user-guide/getting-started/ci-and-automation.md#metrics-block));
`--format md` switches output to Markdown (default
`json`); `--out <path>` writes it to a file instead of stdout (its folder must
exist, or the command exits `2`). The report goes to stdout unless `--out` is
given, also with `--export-html`.

The JSON is one `{ schemaVersion, run, comparison, budgets }`
object, described by `packages/cli/schema/cli-envelope.schema.json`
([JSON output](https://github.com/shuffle-works/sparkforensics/blob/main/docs-site/user-guide/getting-started/ci-and-automation.md#json-output)).

Exit codes: `0` pass, `1` a budget was violated, `2` usage error (bad flags, arguments or
a `--thresholds`/`--budgets` file), `3` a budget was inconclusive (e.g. missing
evidence for a regression check), `4` the candidate log can't be read or
parsed, `5` the baseline log can't be read or parsed, `6` internal error. When
several apply, the worst wins in the order `6`, `5`, `4`, `1`, `3`, `0`; with
several candidates that means the worst line, and a candidate that can't be
read or parsed gives its own line `4`.

> **Node version:** the published `sparkforensics-cli`, `sparkforensics-mcp`,
> and `sparkforensics-server` packages all pre-strip their vendored
> TypeScript to plain JS at publish time, so `npx`-installed use only needs
> Node `>=18` (see each package's `engines` field). A checkout running any of
> the three straight off `packages/*/bin/` against `packages/core/src/*.ts`
> (the monorepo dev-mode fallback) needs a Node version with native
> (unflagged) TypeScript type-stripping instead: `>=22.18.0` on the Node 22
> LTS line, or `>=23.6.0` on Node 23+.

## Deploy modes and server configuration

This app runs in two modes:

- Static mode (e.g. GitHub Pages, or any plain file server): **Choose file**
  is the normal browser-local path for a single event log. **Choose
  rolling-log folder** is available only for an `eventlog_v2_*` directory.
  Deploy the output of `npm run build` from `dist/`. Fetching directly from
  a Spark History Server is not available: the browser's CORS policy blocks
  it and a static host can't proxy the request. If a History Server load
  cannot be used, choose a local event-log file instead.
- Local-server mode is a small Node companion that serves this app *and*
  fetches from a Spark History Server on your behalf (server-to-server, so
  no browser CORS restriction). Useful when the SHS is behind a VPN or
  isn't CORS-configured.

Run local-server mode with:

```bash
npx sparkforensics-server
```

It listens on `http://127.0.0.1:4173` by default (override with `--port` or
the `PORT` env var) and binds to localhost only. Open the URL in Chrome and
use the **Fetch from Spark History Server** disclosure on the intake
screen. The same server serves the MCP tools over streamable HTTP at `/mcp`,
for clients on the same machine; see
[Connecting over HTTP](https://shuffle-works.github.io/sparkforensics/docs/user-guide/mcp-tools#connecting-over-http).

History Server fetching requires local-server mode, a History Server
reachable from the machine running that server, and a supported base
application ID (see [Getting started](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started#load-a-run)
for the full list of accepted forms). Enter an optional attempt separately
from the base application ID. The local server sends no credentials and
follows no upstream redirects. Its recoverable errors intentionally omit
upstream response details; edit the fields or choose a local event-log file
to recover.

During development from a checkout, `npm run local-server` does the same
thing without publishing or installing the package.

### Server configuration

All settings have working defaults. The port (`PORT` or `--port`) and the
`SPARKFORENSICS_*` environment variables are listed in
[Server configuration](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started#server-configuration).

## Learn more

The full documentation is published at
[shuffle-works.github.io/sparkforensics/docs](https://shuffle-works.github.io/sparkforensics/docs/).

- [Getting started guide](https://shuffle-works.github.io/sparkforensics/docs/user-guide/getting-started): reading
  the dashboard, run comparison, CI and automation
- [Understanding findings](https://shuffle-works.github.io/sparkforensics/docs/user-guide/understanding-findings)
- [MCP tools](https://shuffle-works.github.io/sparkforensics/docs/user-guide/mcp-tools)
- [Detector catalog](https://shuffle-works.github.io/sparkforensics/docs/detectors/)
- [Issue tracker](https://github.com/shuffle-works/sparkforensics/issues)

For contributors:

- [Detector table](https://shuffle-works.github.io/sparkforensics/docs/contributor-guide/architecture/detector-contract/threshold-tables#bottleneck-thresholds)
- [Worker protocol](https://shuffle-works.github.io/sparkforensics/docs/contributor-guide/architecture/worker-protocol)
- [Streaming/parsing design](https://shuffle-works.github.io/sparkforensics/docs/contributor-guide/architecture/overview#streaming)
- [Widget layout](https://shuffle-works.github.io/sparkforensics/docs/contributor-guide/architecture/widget-rendering)

Related projects:

- [spark-tuning-reference](https://github.com/shuffle-works/spark-tuning-reference): the Spark tuning reference the docs build on
- [spark-event-corpus-data](https://github.com/shuffle-works/spark-event-corpus-data): public event logs used as test fixtures
- [sparkforensics-operator](https://github.com/shuffle-works/sparkforensics-operator): an Airflow operator, `pip install sparkforensics-operator`

## Development

### Install and run

From a checkout. A dev checkout needs Node >=22.18.0 on the Node 22 LTS line, or >=23.6.0 on
Node 23+ (native TypeScript type-stripping). The `--recurse-submodules` flag
fetches `dev/log-corpus`, which `npm run test:server` needs:

```bash
git clone --recurse-submodules https://github.com/shuffle-works/sparkforensics.git
cd sparkforensics
npm install
npm run dev
```

Open the URL Vite prints. For a production bundle: `npm run build`, then serve `dist/` with
any static file server. Asset URLs are relative, so the bundle also works
under a URL subpath.

> **Note:** The app must be served over HTTP: `file://` URLs block Web
> Worker module imports in Chrome.

### Running tests

```bash
npm test              # single run
npm run test:watch    # watch mode
npm test -- tests/finding-filter.test.js  # single file
npm run test:core     # packages/core: detectors, analyzer, parser, MCP tools
npm run test:cli      # packages/cli
npm run test:mcp      # packages/mcp
npm run test:server   # packages/server
```

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

[FSL-1.1-MIT](LICENSE)
