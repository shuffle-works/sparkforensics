#!/usr/bin/env node
import { parseArgs } from 'node:util';
import {
  readFileSync, writeFileSync, existsSync, realpathSync, statSync,
  mkdtempSync, mkdirSync, rmSync, renameSync, readdirSync, cpSync, appendFileSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import nodeModule from 'node:module';

// Reuse V8's compiled code for the ~100 core modules across runs (Node 22.1+; a no-op on older
// Node, and by NODE_DISABLE_COMPILE_CACHE). It only covers modules loaded after this call.
nodeModule.enableCompileCache?.();

const binDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = dirname(binDir);

// Core loading (vendor-core/ vs core/src): docs-site/contributor-guide/development-setup.md, "Generated and vendored files".
const srcBootstrap = join(pkgDir, '..', 'core', 'src', 'load-node-core.js');
const bootstrapPath = existsSync(srcBootstrap) ? srcBootstrap : join(pkgDir, 'vendor-core', 'load-node-core.js');
const { loadNodeCore } = await import(pathToFileURL(bootstrapPath).href);
const { core, buildId: coreBuildId } = await loadNodeCore(pkgDir);

const {
  collectRun, collectRunPair, findShsBaseline, redactBaselineSelection, resolveFromShs, isShsAttemptsError, validateShsRequest, analyzeRun,
  buildEvidenceReport, toFindingsFilter, evaluateBudgets, regressionPairingError,
  renderComparisonMarkdown, COMPARISON_METRIC_KEYS, taskSnapshot, DEFAULT_NOISE_BAND, buildComparisonOutput, comparedFindings,
  compileNormalizePatterns, MAX_NORMALIZE_PATTERN_LENGTH, MAX_NORMALIZE_PATTERNS, compileConfIgnorePatterns,
  buildHtmlExportData, encodeRunPayload, runPayloadScript, loadThresholdOverrides,
  parseRegressionBudgetFlag, loadBudgetsFile, combineRegressionBudgets, parseStageRegressionBudgetFlag, parseStageQualities,
  parseNonNegativeNumber, parseStageId, parseImpactBands, parseFindingTypes, parseFailOnIntroduced, parseConfigPatchPlatform, parseIntent,
  tunedDetectors, runOutputBlocks, buildEffectiveConf, CLI_SUBCOMMANDS, subcommandUsageLines,
  CLI_ENVELOPE_SCHEMA_VERSION, cliEnvelope, cliRunReport, buildShsFetch, readEnvValue,
} = /** @type {typeof import('../../core/src/node.ts')} */ (core);

/** @typedef {import('../../core/src/analyzed-run.ts').AnalyzedRun} AnalyzedRun */
/** @typedef {import('../../core/src/types.ts').AppModel} AppModel */
/** @typedef {import('../../core/src/cli/budgets.ts').BudgetsConfig} BudgetsConfig */
/** @typedef {import('../../core/src/comparability.ts').CaveatThresholds} CaveatThresholds */
/** @typedef {import('../../core/src/detectors.ts').ThresholdOverrides} ThresholdOverrides */
/** @typedef {import('../../core/src/evidence-report.ts').FindingsFilter} FindingsFilter */
/** @typedef {import('../../core/src/config-patch-format.ts').ConfigPatchPlatform} ConfigPatchPlatform */
/** @typedef {import('../../core/src/intent.ts').Intent} Intent */
/** @typedef {Awaited<ReturnType<typeof collectRun>>} CollectedRun */
/** @typedef {{ name: string, load: () => Promise<CollectedRun> }} Candidate */
/** @typedef {Error & { code?: string, exitCode?: number }} CaughtError */
/** @typedef {ReturnType<typeof parseCliArgs>['values']} CliValues */
/** @typedef {keyof CliValues} CliFlag */
/** @typedef {'max-runtime' | 'max-spill' | 'max-skew' | 'max-failed-task-rate' | 'min-efficiency' | 'max-regression-pct'} NumericBudgetFlag */
/** @typedef {'maxRuntimeMs' | 'maxSpillGb' | 'maxSkewRatio' | 'maxFailedTaskRatePct' | 'minEfficiencyPct' | 'maxRegressionPct'} NumericBudgetField */
/** @typedef {'executor-ratio' | 'unmatched-stages-pct' | 'task-count-change-pct'} CaveatFlag */

// Caught values are `unknown`; the CLI only reads these optional fields off them.
/** @param {unknown} e */
const asCaught = (e) => /** @type {CaughtError} */ (e);

const USAGE = `Usage: sparkforensics-analyze <event-log-file|rolling-log-dir> [options]
       sparkforensics-analyze <event-log-file|rolling-log-dir>... --baseline <path> [options]
       sparkforensics-analyze --shs-base-url <url> --app-id <id> [--attempt-id <id>] [options]
       sparkforensics-analyze --shs-base-url <url> --app-id <id>[:<attempt>] --app-id <id>[:<attempt>]...
                              (--baseline <path> | --baseline-shs-base-url <url> --baseline-app-id <id>) [options]
       sparkforensics-analyze --shs-base-url <url> --app-id <id> --auto-baseline [options]
${subcommandUsageLines()}

Options:
  --format md|json|ndjson          Output format (default: json; ndjson with two or more candidate
                                    logs). ndjson requires --baseline, see "Several candidates".
  --out <path>                    Write output to a file instead of stdout.
  --export-html <dir>              Write a self-contained HTML dashboard for this run into <dir>
                                    (must not exist or be empty). Open <dir>/index.html directly, no
                                    server required. Can be combined with --format/--out, which write
                                    their own separate output unchanged.
  --max-runtime <ms>               Fail if app runtime exceeds this many ms.
  --max-spill <gb>                  Fail if any stage spills more than this many GB.
  --max-skew <ratio>                Fail if any stage's P95/median duration ratio exceeds this.
  --max-failed-task-rate <pct>      Fail if the task failure rate exceeds this percent.
  --min-efficiency <pct>            Fail if busy core time (the share of executor core time
                                    that ran tasks, 100 minus the dashboard's Unused core time)
                                    falls below this percent. Not the dashboard's Efficiency tile.
                                    The six budget flags above and --max-regression-pct take a plain
                                    non-negative decimal such as 90 or 1.5; an empty, negative,
                                    hexadecimal or exponent value is a usage error.
  --shs-base-url <url>              Fetch the run from a Spark History Server instead of a
                                    local file (mutually exclusive with the positional argument).
                                    With --app-id, defaults to $SPARKFORENSICS_SHS_BASE_URL.
  --shs-header <name:value>         Send this header with every request to --shs-base-url. Repeat the
                                    flag for several headers. A command-line value shows in the
                                    process list: pass a secret with --shs-header-env instead.
  --shs-header-env <VAR>            Send the header written name:value in environment variable VAR
                                    (for example a Cookie). Repeat the flag for several headers.
  --shs-bearer-env <VAR>            Send the token in environment variable VAR as
                                    "Authorization: Bearer <token>" to --shs-base-url.
  --shs-basic-env <VAR>             Send the user:password in environment variable VAR as
                                    "Authorization: Basic <base64>" to --shs-base-url.
  --shs-ca-file <path>              PEM file with a certificate authority to trust, in addition to the
                                    system ones, for --shs-base-url. Before Node 22.15 it replaces
                                    NODE_EXTRA_CA_CERTS: put every needed CA in the file.
  --app-id <id>                     Spark application ID to fetch. Required with --shs-base-url.
                                    Repeat it for several candidates from the same server, see
                                    "Several candidates". <id>:<attempt> names an attempt.
  --attempt-id <id>                 Optional attempt ID, used with --shs-base-url and a single
                                    --app-id.
  --baseline <path>                 Compare the run against a baseline local event-log file or
                                    rolling-log directory. Adds a comparison section to the output.
                                    Mutually exclusive with --baseline-shs-base-url.
  --baseline-shs-base-url <url>     Fetch the baseline from a Spark History Server instead of a
                                    local path. It can be a different server than --shs-base-url.
                                    With --baseline-app-id, defaults to $SPARKFORENSICS_SHS_BASE_URL.
  --baseline-shs-header <name:value>, --baseline-shs-header-env <VAR>, --baseline-shs-bearer-env <VAR>,
  --baseline-shs-basic-env <VAR>, --baseline-shs-ca-file <path>
                                    The same options for --baseline-shs-base-url. They do not
                                    inherit the --shs-* values. --auto-baseline reuses the --shs-* ones.
  --baseline-app-id <id>            Baseline application ID. Required with --baseline-shs-base-url.
  --baseline-attempt-id <id>        Optional baseline attempt ID, used with --baseline-shs-base-url.
  --auto-baseline                   With --shs-base-url and one --app-id, compare the run against the most
                                    recent completed application on that server with the same
                                    application name that started before it. The report names the
                                    baseline and the reason (baselineSelection). With no such
                                    application the run is analyzed alone; with a flag that
                                    requires a baseline, the report is still written and the exit
                                    code is 5. Mutually exclusive
                                    with --baseline and --baseline-shs-base-url.
  --max-regression-pct <pct>        Requires a baseline. Fail if the regression metric (see
                                    --regression-metric) regressed by more than this percent.
  --regression-metric <key>         Metric key to check with --max-regression-pct (default:
                                    wallClock). Requires a baseline and --max-regression-pct.
  --regression-budget <metric>:<pct>
                                    Requires a baseline. Fail if <metric> regressed by more than
                                    <pct> percent. Repeat the flag for several metrics. A metric can
                                    be budgeted once across this flag, --budgets and the
                                    --max-regression-pct/--regression-metric pair (which counts as
                                    one more budget).
  --budgets <file>                  Requires a baseline. JSON file {"regression": {"<metric>": <pct>}}
                                    with the same budgets as --regression-budget. Unknown keys and
                                    metrics, and a percentage that is not a non-negative number, are
                                    rejected.
  --stage-regression-budget <metric>:<pct>
                                    Requires a baseline. Fail if any paired stage's <metric>
                                    (executorRunTime, executorCpuTime, memoryBytesSpilled,
                                    diskBytesSpilled, shuffleReadBytes, shuffleWriteBytes) grew
                                    by more than <pct> percent against its baseline stage.
                                    Repeat the flag for several metrics. inputBytes and outputBytes
                                    are refused (usage error): volume has no regression direction.
                                    Inconclusive (exit 3) when no stage pairs or the metric is missing.
  --stage-quality <q[,q]>           Requires --stage-regression-budget. Pair qualities the stage
                                    budgets read, from exact, structural, aligned (default:
                                    exact,structural; an aligned pair may compare different work).
  --fail-on-introduced <band|all>   Requires a baseline. Fail if any finding was introduced by
                                    the candidate matching this impact band (or any, with "all").
                                    A finding the baseline also has at the same place is not
                                    introduced, unless its band worsens to exactly this band.
  --redact                          Pseudonymize the app id, the app name and every host name and
                                    IP address in the output (app-1, host-1, ...), including the
                                    host of any URL. A user name in URL credentials, after /user/,
                                    /home/ or /Users/, or in a user= value becomes redacted-user.
                                    Other paths, table names and SQL text are kept as written, so
                                    check the output before sharing it outside the environment
                                    that produced it.
  --impact <band[,band]>            Filter the output's findings array to these impact bands
                                    (critical, warning, info). Without it the array lists
                                    critical and warning findings only; notesHidden counts the
                                    info findings left out, and --impact critical,warning,info
                                    lists all. recommendations, cleanChecks, notRunChecks and
                                    the summary counts stay on the full, unfiltered set.
  --type <type[,type]>              Filter the output's findings array to these finding types. An
                                    unknown band or type is a usage error.
  --stage <id>                      Filter the output's findings array to this stage id (a
                                    non-negative integer),
                                    including a SQL plan finding whose only stage it is.
  --intent <cost|performance>       Order the findings and recommendations by what their fixes
                                    recover: run time (performance) or core time (cost). Each finding
                                    then carries intentNote: its savings figure and the fixes that
                                    move the other metric the wrong way, with the reason (the size of
                                    that move is not estimated). The verdict keeps its own order.
                                    Without it the report is unchanged.
  --normalize-path <regex>          Requires a baseline. Repeatable. A regular expression whose every
                                    match in a plan node's text is replaced with a fixed token before
                                    stages are paired between the runs, so run-specific text, such as
                                    an output directory that differs per run, does not keep the same
                                    stage from pairing. Despite the name it is a generic pattern, not
                                    only for paths. It affects stage pairing and the runtime coverage
                                    and confidence derived from it, never the findings. Up to
                                    ${MAX_NORMALIZE_PATTERNS} patterns of ${MAX_NORMALIZE_PATTERN_LENGTH} characters; a pattern
                                    that matches the empty string is refused.
  --ignore-conf <regex>             Requires a baseline. Repeatable. A regular expression matched
                                    against Spark configuration keys: a key that matches is left out
                                    of the comparison's configuration check, for keys that differ by
                                    design, such as a per-run output path. Per-run identity keys
                                    (application id, start time, driver address, UI and proxy URLs)
                                    are always left out.
                                    Same limits as --normalize-path.
  --noise-band-pct <pct>            Requires a baseline. A metric that differs from the baseline by
                                    less than this percentage is marked withinNoise (default 2). It
                                    never changes a metric's direction.
  --executor-ratio <n>              Requires a baseline. When mean executors differ by more than this
                                    factor (default 1.5), the verdict says the wall-clock change
                                    reflects executor availability.
  --unmatched-stages-pct <pct>      Requires a baseline. When more than this percentage of the
                                    baseline's stages pair with no candidate stage (default 20), the
                                    verdict says the plans differ.
  --task-count-change-pct <pct>     Requires a baseline. When the task count changes by more than
                                    this percentage (default 25), the verdict calls out the task
                                    count change.
  --thresholds <file>               Run the detectors with the threshold overrides in this JSON
                                    file ({"<detector>": {"<threshold>": value}}; names, units and
                                    defaults are in the report's detectors catalog). Findings a
                                    tuned detector produces are marked and their impact estimates
                                    flagged as uncalibrated. Applies to --baseline too; the
                                    --export-html dashboard keeps the default thresholds.
  --config-patch <platform>         Add the Spark properties the remediations set, as a patch you can
                                    copy: report.configPatch.rendered.text in the JSON, a "Config
                                    patch" section in --format md. platform is spark-submit (--conf
                                    flags), glue (job arguments JSON) or emr-serverless
                                    (sparkSubmitParameters and applicationConfiguration JSON).
                                    configPatch.properties lists the properties for any platform.
                                    A finding's alternative fixes are in configPatch.alternatives
                                    as options to choose from, never in the patch.
                                    Nothing is applied. An unknown platform is a usage error.
  --conf-keys <key[,key]>           Narrow the JSON output's effectiveConf to these Spark
                                    properties. Keys the log does not contain are listed as absent.
  --conf-redact-regex <pattern>     Also withhold the value of any Spark property whose key or
                                    value matches this pattern, on top of Spark's default secret
                                    pattern and the job's own spark.redaction.regex.

Several candidates: pass two or more logs as positional arguments, or two or more --app-id values
with one --shs-base-url, with a baseline (--baseline or --baseline-shs-base-url), to compare each
against the baseline, which is parsed once. Output is NDJSON, one line per candidate in
argument order: {"log", "status", "exitCode", "error", "budgets", "candidate", "comparison"}.
status is pass, violation, inconclusive or error. A candidate that cannot be read or parsed gets
an "error" line (exitCode 4, candidate and comparison null); the rest still run. An internal
failure while analyzing one candidate gets an "error" line with exitCode 6. With --redact, "log"
and the stderr prefixes name a candidate by position (candidate-1, candidate-2, ...) and an error
line carries a generic message, so no candidate path or application ID is written. "log" is the
path, or the --app-id value as given. Not combinable with --export-html, --format json|md, or a mix
of positional logs and --shs-base-url. --format ndjson with a single --app-id is not supported. The exit code is the worst line, in the order
6, 5, 4, 1, 3, 0; a usage error exits 2 before any candidate runs.

Exit codes: 0 pass, 1 a budget was violated, 2 usage error (bad flags or arguments, an unreadable
or invalid --thresholds or --budgets file), 3 a budget was inconclusive, 4 the candidate log could
not be read or parsed (or the --shs-base-url fetch failed), 5 the baseline could not be read
or parsed (no candidate lines are written), or --auto-baseline found no baseline for a flag that
needs one (the report is still written), 6 internal error (including a failed --export-html).
With --redact, a log that cannot be read, parsed or analyzed is reported by its role (the baseline,
the candidate, or candidate N with several candidates) instead of the error text, which may carry
its path.
`;

/** @param {string[]} argv */
function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      format: { type: 'string' },
      'max-runtime': { type: 'string' },
      'max-spill': { type: 'string' },
      'max-skew': { type: 'string' },
      'max-failed-task-rate': { type: 'string' },
      'min-efficiency': { type: 'string' },
      'shs-base-url': { type: 'string' },
      'shs-header': { type: 'string', multiple: true },
      'shs-header-env': { type: 'string', multiple: true },
      'shs-bearer-env': { type: 'string' },
      'shs-basic-env': { type: 'string' },
      'shs-ca-file': { type: 'string' },
      'baseline-shs-header': { type: 'string', multiple: true },
      'baseline-shs-header-env': { type: 'string', multiple: true },
      'baseline-shs-bearer-env': { type: 'string' },
      'baseline-shs-basic-env': { type: 'string' },
      'baseline-shs-ca-file': { type: 'string' },
      'app-id': { type: 'string', multiple: true },
      'attempt-id': { type: 'string' },
      baseline: { type: 'string' },
      'baseline-shs-base-url': { type: 'string' },
      'baseline-app-id': { type: 'string' },
      'baseline-attempt-id': { type: 'string' },
      'auto-baseline': { type: 'boolean' },
      'max-regression-pct': { type: 'string' },
      'regression-metric': { type: 'string' },
      'regression-budget': { type: 'string', multiple: true },
      budgets: { type: 'string' },
      'stage-regression-budget': { type: 'string', multiple: true },
      'stage-quality': { type: 'string' },
      'fail-on-introduced': { type: 'string' },
      redact: { type: 'boolean' },
      'export-html': { type: 'string' },
      impact: { type: 'string' },
      type: { type: 'string' },
      stage: { type: 'string' },
      intent: { type: 'string' },
      thresholds: { type: 'string' },
      'normalize-path': { type: 'string', multiple: true },
      'ignore-conf': { type: 'string', multiple: true },
      'noise-band-pct': { type: 'string' },
      'executor-ratio': { type: 'string' },
      'unmatched-stages-pct': { type: 'string' },
      'task-count-change-pct': { type: 'string' },
      'conf-keys': { type: 'string' },
      'conf-redact-regex': { type: 'string' },
      'config-patch': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  return { values, positionals };
}

/** @param {string} message @param {number} code */
function bail(message, code) {
  process.stderr.write(message);
  process.exitCode = code;
}

/** @param {string | undefined} value */
function splitCsv(value) {
  if (value === undefined) return undefined;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

// The provenance stamp: this CLI's own name and version, and the build id of the core it loaded
// (vendor-core/'s stamp or core/src's hash, see load-node-core.js). The JSON report carries it as the
// `generator` block, the HTML export as one "<name> <version>" producer string.
function generatorInfo() {
  const { name, version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  return { name, version, buildId: coreBuildId };
}

function exportProducer() {
  const { name, version } = generatorInfo();
  return `${name} ${version}`;
}

/** @param {string} destDir @param {AnalyzedRun} run @param {{ redact: boolean }} options */
async function writeHtmlExport(destDir, run, { redact }) {
  const exportData = buildHtmlExportData(run, {
    redact, buildId: coreBuildId, producer: exportProducer(),
  });

  // Published install: packages/cli/export-template/ (populated by
  // scripts/vendor-export-template.mjs at prepack time). Monorepo dev mode:
  // fall back to the repo-root dist-export/ build output directly, same
  // fallback pattern as the core loading's vendor-core/ -> core/src/ resolution.
  const vendoredTemplate = join(pkgDir, 'export-template');
  const templateDir = existsSync(vendoredTemplate) ? vendoredTemplate : join(pkgDir, '..', '..', 'dist-export');
  if (!existsSync(templateDir)) {
    throw new Error(`export template not found at ${templateDir} (run \`npm run build:export\` first)`);
  }

  const parentDir = dirname(destDir);
  mkdirSync(parentDir, { recursive: true });
  const tempDir = mkdtempSync(join(parentDir, '.sparkforensics-export-'));
  try {
    cpSync(templateDir, tempDir, { recursive: true });
    // The dashboard download's encoding too (gzip + base64); decodeRunPayload
    // (hydrate-store.ts) reverses it. runPayloadScript explains why base64
    // needs no escaping.
    writeFileSync(join(tempDir, 'data.js'), `${runPayloadScript(encodeRunPayload(exportData))}\n`);
    // Clear destDir (confirmed empty-or-absent by the caller) right before the
    // rename to avoid platform rename-onto-dir quirks. Kept inside the try so a
    // rename failure surfaces the same actionable error as a write failure.
    rmSync(destDir, { recursive: true, force: true });
    renameSync(tempDir, destDir);
  } catch (e) {
    throw new Error(`${asCaught(e).message} (export left at ${tempDir}; remove it manually)`, { cause: e });
  }
}

const SHS_FLAG_BY_FIELD = { baseUrl: '--shs-base-url', appId: '--app-id', attemptId: '--attempt-id' };
const BASELINE_SHS_FLAG_BY_FIELD = { baseUrl: '--baseline-shs-base-url', appId: '--baseline-app-id', attemptId: '--baseline-attempt-id' };

// "<id>" or "<id>:<attempt>". The attempt ID charset has no ':', so the first one always splits.
/** @param {string} spec */
function parseAppSpec(spec) {
  const at = spec.indexOf(':');
  return at === -1 ? { appId: spec, attemptId: undefined } : { appId: spec.slice(0, at), attemptId: spec.slice(at + 1) };
}

// Names the invalid fields of an SHS request in the flags the user typed, or returns null.
/** @param {{ baseUrl?: unknown, appId?: unknown, attemptId?: unknown }} request @param {Record<string, string>} flagByField */
function shsRequestError(request, flagByField) {
  const { errors } = validateShsRequest(request);
  const invalid = Object.entries(errors).filter(([, message]) => message);
  if (invalid.length === 0) return null;
  return invalid.map(([field, message]) => `Invalid ${flagByField[field]}: ${message}`).join('\n');
}

const EXIT = { PASS: 0, VIOLATION: 1, USAGE: 2, INCONCLUSIVE: 3, CANDIDATE_UNREADABLE: 4, BASELINE_UNREADABLE: 5, INTERNAL: 6 };

// Worst-wins order of the exit codes several candidates can produce, least to most severe:
// 0, 3, 1, 4, 5, 6. (2 is a usage error and exits before any candidate runs.)
const EXIT_SEVERITY = Object.fromEntries([0, 3, 1, 4, 5, 6].map((code, rank) => [code, rank]));

// Marks a read/parse failure with the exit code of the log it came from.
/** @template T @param {Promise<T>} promise @param {number} exitCode @returns {Promise<T>} */
const unreadable = (promise, exitCode) => promise.catch((/** @type {CaughtError} */ e) => { e.exitCode = exitCode; throw e; });

// The fetch options for one History Server, from its --<prefix>-header, -header-env, -bearer-env,
// -basic-env and -ca-file flags. Throws a usage message that never quotes a header value or secret.
/**
 * @param {CliValues} values @param {'shs' | 'baseline-shs'} prefix @param {boolean} serverGiven
 * @param {typeof fetch | undefined} injectedFetch
 * @returns {{ fetchImpl?: typeof fetch }}
 */
function shsFetchOptions(values, prefix, serverGiven, injectedFetch) {
  const headers = values[`${prefix}-header`];
  const headerEnvs = values[`${prefix}-header-env`];
  const bearerEnv = values[`${prefix}-bearer-env`];
  const basicEnv = values[`${prefix}-basic-env`];
  const caFile = values[`${prefix}-ca-file`];
  if (!serverGiven) {
    if ([headers, headerEnvs, bearerEnv, basicEnv, caFile].some((flag) => flag !== undefined)) {
      throw new Error(`The --${prefix}-header, -header-env, -bearer-env, -basic-env and -ca-file options require --${prefix === 'shs' ? '' : 'baseline-'}shs-base-url.`);
    }
    return injectedFetch ? { fetchImpl: injectedFetch } : {};
  }
  let built;
  try {
    built = buildShsFetch({
      headers: [...(headers ?? []), ...(headerEnvs ?? []).map((name) => readEnvValue(name))],
      bearerToken: bearerEnv === undefined ? undefined : readEnvValue(bearerEnv),
      basicCredentials: basicEnv === undefined ? undefined : readEnvValue(basicEnv),
      caFile,
    });
  } catch (e) {
    throw new Error(`--${prefix}-*: ${asCaught(e).message}`, { cause: e });
  }
  const fetchImpl = built ?? injectedFetch;
  return fetchImpl ? { fetchImpl } : {};
}

// resolveFromShs, with the CLI argument that picks an attempt named in its multi-attempt error.
/**
 * @param {string} baseUrl @param {string} appId @param {string | undefined} attemptId
 * @param {{ fetchImpl?: typeof fetch }} opts @param {string} attemptArg
 */
const fetchFromShs = (baseUrl, appId, attemptId, opts, attemptArg) => resolveFromShs(baseUrl, appId, attemptId, opts)
  .catch((/** @type {unknown} */ e) => {
    if (isShsAttemptsError(e)) e.message += ` Pass ${attemptArg} to choose one.`;
    throw e;
  });

// The --redact stand-in for a log failure's own message, which may carry the log path (and so the app id).
/** @param {string} role @param {number} exitCode */
const redactedFailure = (role, exitCode) => `${role} could not be ${exitCode === EXIT.INTERNAL ? 'analyzed' : 'read or parsed'}.`;

// One baseline against several candidates, one NDJSON line each. The baseline is parsed and
// analyzed once; candidates run one at a time so only one parsed log is held at once. A candidate
// that cannot be read or parsed yields an "error" line (exit code 4) and the rest still run. Under --redact
// a candidate is named by its position (candidate-1, ...): log file names and app ids identify the run.
// loadBaseline() and each candidate's load() resolve to { appModel }, the parsed log from a local file or a History Server.
/**
 * @param {{
 *   candidates: Candidate[], loadBaseline: () => Promise<CollectedRun>, budgets: BudgetsConfig,
 *   thresholds: ThresholdOverrides | undefined, findingsFilter: FindingsFilter, intent: Intent | undefined, redact: boolean | undefined,
 *   outPath: string | undefined, confKeys: string[] | undefined, confRedactRegex: string | undefined,
 *   normalizePath: string[] | undefined, ignoreConf: string[] | undefined, noiseBand: number | undefined,
 *   caveatThresholds: Partial<CaveatThresholds>, configPatchPlatform: ConfigPatchPlatform | undefined,
 * }} options
 */
async function runMultiLog({
  candidates, loadBaseline, budgets, thresholds, findingsFilter, intent, redact, outPath, confKeys, confRedactRegex, normalizePath, ignoreConf, noiseBand, caveatThresholds, configPatchPlatform,
}) {
  let baselineRun;
  try {
    baselineRun = analyzeRun((await loadBaseline()).appModel, { thresholds });
  } catch (e) {
    process.stderr.write(`${redact ? redactedFailure('The baseline', EXIT.BASELINE_UNREADABLE) : asCaught(e).message}\n`);
    process.exitCode = EXIT.BASELINE_UNREADABLE;
    return;
  }
  if (outPath) writeFileSync(outPath, '');
  /** @param {object} line */
  const emit = (line) => {
    const text = `${JSON.stringify(line)}\n`;
    if (outPath) appendFileSync(outPath, text);
    else process.stdout.write(text);
  };

  let worstExit = 0;
  for (const [index, { name, load }] of candidates.entries()) {
    const log = redact ? `candidate-${index + 1}` : name;
    let line;
    try {
      const { appModel: parsed } = await unreadable(load(), EXIT.CANDIDATE_UNREADABLE);
      const candidateRun = analyzeRun(parsed, { thresholds });
      const { appModel } = candidateRun;
      const { comparison, output } = buildComparisonOutput(
        { label: 'baseline', ...baselineRun },
        { label: 'candidate', ...candidateRun },
        { redact, normalizePath, ignoreConf, confRedactRegex, noiseBand, caveatThresholds, generator: generatorInfo() },
      );
      const { json, notesHidden } = buildEvidenceReport(appModel, { redact, findingsFilter, markdown: false, thresholds, configPatchPlatform, intent });
      const { results, violated, inconclusive } = evaluateBudgets({ appModel, catalog: comparedFindings(candidateRun), budgets, comparison, thresholds });
      for (const r of results) {
        if (r.status !== 'pass') process.stderr.write(`${log}: [${r.status === 'violation' ? 'violation' : 'inconclusive'}] ${r.name}: ${r.detail}\n`);
      }
      const exitCode = violated ? EXIT.VIOLATION : inconclusive ? EXIT.INCONCLUSIVE : EXIT.PASS;
      const run = cliRunReport({ json, notesHidden }, runOutputBlocks(appModel, { redact, thresholds, confKeys, confRedactRegex, generator: generatorInfo() }));
      const envelope = cliEnvelope({ run, comparison: output, budgets: results });
      line = {
        log,
        status: violated ? 'violation' : inconclusive ? 'inconclusive' : 'pass',
        exitCode,
        error: null,
        ...envelope,
      };
    } catch (e) {
      const exitCode = asCaught(e).exitCode ?? EXIT.INTERNAL;
      const error = redact ? redactedFailure(`Candidate ${index + 1}`, exitCode) : asCaught(e).message;
      process.stderr.write(`${log}: [error] ${error}\n`);
      line = {
        log, status: 'error', exitCode, error,
        schemaVersion: CLI_ENVELOPE_SCHEMA_VERSION, run: null, comparison: null, budgets: [],
      };
    }
    emit(line);
    if (EXIT_SEVERITY[line.exitCode] > EXIT_SEVERITY[worstExit]) worstExit = line.exitCode;
  }
  process.exitCode = worstExit;
}

// Any failure not handled below (a bug, a write that fails after the checks) exits 6 instead of crashing with
// Node's own exit code, which would read as a violation.
/** @param {string[]} argv @param {{ fetchImpl?: typeof fetch }} [options] */
export async function main(argv, options) {
  try {
    await runCli(argv, options);
  } catch (e) {
    // A missing or non-file path is the user's to fix: the message alone, without a stack trace.
    const pathProblem = asCaught(e)?.code === 'ENOENT' || asCaught(e)?.code === 'EISDIR';
    process.stderr.write(pathProblem ? `${asCaught(e).message}\n` : `Internal error: ${asCaught(e)?.stack ?? e}\n`);
    process.exitCode = EXIT.INTERNAL;
  }
}

// Why --out cannot be written, or undefined when it can: its parent folder must exist and the
// target must not be a folder. Checked before the log is parsed, like --export-html's target.
/** @param {string} outPath */
function outPathProblem(outPath) {
  const target = resolve(outPath);
  const parent = dirname(target);
  try {
    if (!statSync(parent).isDirectory()) return `${parent} is not a directory`;
  } catch (e) {
    return asCaught(e).code === 'ENOENT' ? `${parent} does not exist (ENOENT)` : `${parent} cannot be read (${asCaught(e).code})`;
  }
  if (existsSync(target) && statSync(target).isDirectory()) return `${target} is a directory`;
  return undefined;
}

/** @param {string[]} argv @param {{ fetchImpl?: typeof fetch }} [options] */
async function runCli(argv, { fetchImpl } = {}) {
  const subcommand = CLI_SUBCOMMANDS.find(({ name }) => name === argv[0]);
  if (subcommand) {
    const { exitCode, stdout, stderr } = subcommand.run(argv.slice(1));
    process.exitCode = exitCode;
    if (stderr) process.stderr.write(stderr);
    process.stdout.write(stdout);
    return;
  }
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (e) {
    // node:util parseArgs throws a TypeError with an ERR_PARSE_ARGS_* code for
    // unknown flags and flags missing their value: a usage error, not exit 1.
    if (!asCaught(e)?.code?.startsWith('ERR_PARSE_ARGS_')) throw e;
    return bail(`${asCaught(e).message}\n${USAGE}`, 2);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stderr.write(USAGE);
    process.exitCode = 0;
    return;
  }
  // A flag wins over the environment default, which applies only where an application ID asks for a server.
  const envShsBaseUrl = process.env.SPARKFORENSICS_SHS_BASE_URL;
  if (envShsBaseUrl) {
    if (values['app-id'] !== undefined) values['shs-base-url'] ??= envShsBaseUrl;
    if (values['baseline-app-id'] !== undefined) values['baseline-shs-base-url'] ??= envShsBaseUrl;
  }

  const usingShs = values['shs-base-url'] !== undefined;
  // One entry per --app-id: { appId, attemptId, name }, name being the --app-id value as given.
  let shsCandidates = [];
  if (usingShs) {
    if (positionals.length > 0) {
      return bail(`Pass either <event-log-file|rolling-log-dir> or --shs-base-url, not both.\n${USAGE}`, 2);
    }
    if (values['app-id'] === undefined) {
      return bail(`--shs-base-url requires --app-id.\n${USAGE}`, 2);
    }
    const specs = values['app-id'];
    if (values['attempt-id'] !== undefined && (specs.length > 1 || specs[0].includes(':'))) {
      return bail(`--attempt-id applies to a single --app-id; with several applications write --app-id <id>:<attempt>.\n${USAGE}`, 2);
    }
    for (const spec of specs) {
      const { appId, attemptId } = parseAppSpec(spec);
      if (attemptId === '') return bail(`Invalid --app-id: an attempt must follow ":" in "${spec}".\n${USAGE}`, 2);
      const message = shsRequestError({
        baseUrl: values['shs-base-url'], appId, attemptId: attemptId ?? values['attempt-id'],
      }, SHS_FLAG_BY_FIELD);
      if (message) return bail(`${message}\n${USAGE}`, 2);
      shsCandidates.push({ appId, attemptId: attemptId ?? values['attempt-id'], name: spec });
    }
  } else {
    if (values['app-id'] !== undefined || values['attempt-id'] !== undefined) {
      return bail(`--app-id/--attempt-id require --shs-base-url or SPARKFORENSICS_SHS_BASE_URL.\n${USAGE}`, 2);
    }
    if (positionals.length === 0 || (positionals.length > 1 && values.baseline === undefined && values['baseline-shs-base-url'] === undefined)) {
      return bail(USAGE, 2);
    }
  }

  let usingBaselineShs = values['baseline-shs-base-url'] !== undefined;
  const autoBaseline = values['auto-baseline'] === true;
  if (autoBaseline) {
    if (!usingShs || shsCandidates.length !== 1) {
      return bail(`--auto-baseline requires --shs-base-url and exactly one --app-id.\n${USAGE}`, 2);
    }
    if (values.baseline !== undefined || usingBaselineShs || values['baseline-app-id'] !== undefined) {
      return bail(`--auto-baseline cannot be combined with --baseline or --baseline-shs-base-url.\n${USAGE}`, 2);
    }
  }
  if (usingBaselineShs) {
    if (values.baseline !== undefined) {
      return bail(`Pass either --baseline <path> or --baseline-shs-base-url, not both.\n${USAGE}`, 2);
    }
    if (values['baseline-app-id'] === undefined) {
      return bail(`--baseline-shs-base-url requires --baseline-app-id.\n${USAGE}`, 2);
    }
    const message = shsRequestError({
      baseUrl: values['baseline-shs-base-url'], appId: values['baseline-app-id'], attemptId: values['baseline-attempt-id'],
    }, BASELINE_SHS_FLAG_BY_FIELD);
    if (message) return bail(`${message}\n${USAGE}`, 2);
  } else if (values['baseline-app-id'] !== undefined || values['baseline-attempt-id'] !== undefined) {
    return bail(`--baseline-app-id/--baseline-attempt-id require --baseline-shs-base-url or SPARKFORENSICS_SHS_BASE_URL.\n${USAGE}`, 2);
  }
  let usingBaseline = values.baseline !== undefined || usingBaselineShs;

  if (values.format !== undefined && !['json', 'md', 'ndjson'].includes(values.format)) {
    return bail(`Invalid value for --format (expected "json", "md" or "ndjson").\n${USAGE}`, 2);
  }
  // Two or more candidates, or an explicit ndjson, run the multi-candidate mode.
  // A single --app-id is a single candidate, and --format ndjson stays a local-log mode for it.
  const multiLog = usingShs ? shsCandidates.length > 1 : (positionals.length > 1 || values.format === 'ndjson');
  if (multiLog) {
    if (!usingBaseline) {
      return bail(`${usingShs ? 'Several --app-id values' : '--format ndjson'} require --baseline or --baseline-shs-base-url.\n${USAGE}`, 2);
    }
    if (values.format !== undefined && values.format !== 'ndjson') {
      return bail(`Several candidates write NDJSON; --format ${values.format} cannot be combined with them.\n${USAGE}`, 2);
    }
    if (values['export-html'] !== undefined) {
      return bail(`--export-html writes one dashboard and cannot be combined with several candidates.\n${USAGE}`, 2);
    }
  } else if (values.format === 'ndjson') {
    return bail(`--format ndjson requires --baseline and a local candidate log.\n${USAGE}`, 2);
  }

  if (values.out) {
    const problem = outPathProblem(values.out);
    if (problem) return bail(`--out: ${problem}.\n${USAGE}`, 2);
  }

  let exportHtmlDir;
  if (values['export-html'] !== undefined) {
    exportHtmlDir = resolve(values['export-html']);
    // readdirSync throws ENOTDIR when the path exists but is a regular file
    // (e.g. a report path accidentally reused as the export target): catch
    // that here so it becomes a clean bail() instead of an uncaught crash.
    let existingContents;
    try {
      existingContents = existsSync(exportHtmlDir) ? readdirSync(exportHtmlDir) : [];
    } catch (e) {
      return bail(`--export-html: ${exportHtmlDir} exists but is not a directory (${asCaught(e).message}).\n${USAGE}`, 2);
    }
    if (existingContents.length > 0) {
      return bail(`--export-html: ${exportHtmlDir} already exists and is not empty.\n${USAGE}`, 2);
    }
  }

  // Single source of truth for which flags need --baseline: append a future
  // flag here rather than adding its own OR-condition (easy to forget).
  /** @type {CliFlag[]} */
  const BASELINE_DEPENDENT_FLAGS = ['max-regression-pct', 'regression-metric', 'fail-on-introduced', 'regression-budget', 'budgets', 'normalize-path', 'ignore-conf', 'noise-band-pct', 'executor-ratio', 'unmatched-stages-pct', 'task-count-change-pct', 'stage-regression-budget', 'stage-quality'];
  if (!usingBaseline && !autoBaseline && BASELINE_DEPENDENT_FLAGS.some((flag) => values[flag] !== undefined)) {
    return bail(`--max-regression-pct/--regression-metric/--regression-budget/--budgets/--stage-regression-budget/--stage-quality/--fail-on-introduced/--ignore-conf/--noise-band-pct/--executor-ratio/--unmatched-stages-pct/--task-count-change-pct/--normalize-path require --baseline or --baseline-shs-base-url.\n${USAGE}`, 2);
  }
  const pairingError = regressionPairingError(
    // regressionPairingError only tests presence; the value is parsed below with the other budget flags.
    { regressionMetric: values['regression-metric'], maxRegressionPct: values['max-regression-pct'] === undefined ? undefined : Number(values['max-regression-pct']) },
    { metric: '--regression-metric', pct: '--max-regression-pct' },
  );
  if (pairingError) return bail(`${pairingError}\n${USAGE}`, 2);
  if (values['regression-metric'] !== undefined && !COMPARISON_METRIC_KEYS.includes(values['regression-metric'])) {
    return bail(`Unknown --regression-metric "${values['regression-metric']}" (expected one of: ${COMPARISON_METRIC_KEYS.join(', ')}).\n${USAGE}`, 2);
  }

  /** @type {BudgetsConfig} */
  const budgets = {};
  /** @type {Record<NumericBudgetFlag, NumericBudgetField>} */
  const NUMERIC_BUDGET_FLAGS = {
    'max-runtime': 'maxRuntimeMs', 'max-spill': 'maxSpillGb', 'max-skew': 'maxSkewRatio',
    'max-failed-task-rate': 'maxFailedTaskRatePct', 'min-efficiency': 'minEfficiencyPct',
    'max-regression-pct': 'maxRegressionPct',
  };
  try {
    for (const [flag, field] of /** @type {[NumericBudgetFlag, NumericBudgetField][]} */ (Object.entries(NUMERIC_BUDGET_FLAGS))) {
      if (values[flag] != null) budgets[field] = parseNonNegativeNumber(values[flag], `--${flag}`);
    }
  } catch (e) {
    return bail(`${asCaught(e).message}\n${USAGE}`, 2);
  }
  // Only set when the user passed --regression-metric: evaluateBudgets() treats
  // "regressionMetric is set" as "caller asked for a regression check", so
  // defaulting it here would trip that guard on runs that touched neither flag.
  // checkRegression falls back to 'wallClock' itself once maxRegressionPct is set.
  if (values['regression-metric'] !== undefined) budgets.regressionMetric = values['regression-metric'];
  if (values['fail-on-introduced'] !== undefined) {
    try {
      budgets.failOnIntroduced = parseFailOnIntroduced(values['fail-on-introduced'], '--fail-on-introduced');
    } catch (e) {
      return bail(`${asCaught(e).message}\n${USAGE}`, 2);
    }
  }

  // --regression-budget and --budgets add to the legacy pair; a metric budgeted twice is refused.
  if (values['regression-budget'] !== undefined || values.budgets !== undefined) {
    try {
      const extra = (values['regression-budget'] ?? []).map((spec) => (
        { origin: '--regression-budget', budget: parseRegressionBudgetFlag(spec) }));
      if (values.budgets !== undefined) {
        for (const budget of loadBudgetsFile(values.budgets)) extra.push({ origin: '--budgets', budget });
      }
      const legacy = budgets.maxRegressionPct === undefined ? [] : [{
        origin: '--max-regression-pct/--regression-metric',
        budget: { metric: budgets.regressionMetric ?? 'wallClock', maxPct: budgets.maxRegressionPct },
      }];
      combineRegressionBudgets([...legacy, ...extra]);
      budgets.regressionBudgets = extra.map((e) => e.budget);
    } catch (e) {
      return bail(`${asCaught(e).message}\n${USAGE}`, 2);
    }
  }

  if (values['stage-quality'] !== undefined && values['stage-regression-budget'] === undefined) {
    return bail(`--stage-quality requires --stage-regression-budget.\n${USAGE}`, 2);
  }
  if (values['stage-regression-budget'] !== undefined) {
    try {
      const stageBudgets = values['stage-regression-budget'].map(parseStageRegressionBudgetFlag);
      combineRegressionBudgets(stageBudgets.map((budget) => ({ origin: '--stage-regression-budget', budget })));
      budgets.stageRegressionBudgets = stageBudgets;
      if (values['stage-quality'] !== undefined) budgets.stageQualities = parseStageQualities(values['stage-quality'], '--stage-quality');
    } catch (e) {
      return bail(`${asCaught(e).message}\n${USAGE}`, 2);
    }
  }

  let impactBand;
  let type;
  let stageId;
  /** @type {ConfigPatchPlatform | undefined} */
  let configPatchPlatform;
  let intent;
  try {
    if (values.impact !== undefined) impactBand = parseImpactBands(values.impact, '--impact');
    if (values.type !== undefined) type = parseFindingTypes(values.type, '--type');
    if (values.stage !== undefined) stageId = parseStageId(values.stage, '--stage');
    if (values['config-patch'] !== undefined) configPatchPlatform = parseConfigPatchPlatform(values['config-patch'], '--config-patch');
    if (values.intent !== undefined) intent = parseIntent(values.intent, '--intent');
  } catch (e) {
    return bail(`${asCaught(e).message}\n${USAGE}`, 2);
  }
  const findingsFilter = toFindingsFilter(impactBand, type, stageId);

  // Read before any log is parsed: a bad file refuses the run rather than falling back to defaults.
  let thresholds;
  if (values.thresholds !== undefined) {
    try {
      thresholds = loadThresholdOverrides(values.thresholds);
    } catch (e) {
      return bail(`--thresholds: ${asCaught(e).message}\n`, 2);
    }
  }

  // Compiled before any log is parsed so a bad pattern is a usage error, not a late crash.
  const normalizePath = values['normalize-path'];
  if (normalizePath !== undefined) {
    try {
      compileNormalizePatterns(normalizePath);
    } catch (e) {
      return bail(`--normalize-path: ${asCaught(e).message}\n`, 2);
    }
  }

  const ignoreConf = values['ignore-conf'];
  if (ignoreConf !== undefined) {
    try {
      compileConfIgnorePatterns(ignoreConf);
    } catch (e) {
      return bail(`--ignore-conf: ${asCaught(e).message}\n`, 2);
    }
  }
  let noiseBand;
  if (values['noise-band-pct'] !== undefined) {
    const pct = Number(values['noise-band-pct']);
    if (values['noise-band-pct'].trim() === '' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      return bail(`--noise-band-pct needs a number from 0 to 100 (default ${DEFAULT_NOISE_BAND * 100}).\n${USAGE}`, 2);
    }
    noiseBand = pct / 100;
  }
  /** @type {Partial<CaveatThresholds>} */
  const caveatThresholds = {};
  // [flag, option, divisor to the option's unit, lowest, highest], in the flag's unit.
  for (const [flag, option, divisor, min, max] of /** @type {[CaveatFlag, keyof CaveatThresholds, number, number, number][]} */ ([
    ['executor-ratio', 'executorRatio', 1, 1, Infinity],
    ['unmatched-stages-pct', 'unmatchedShare', 100, 0, 100],
    ['task-count-change-pct', 'taskCountChange', 100, 0, Infinity],
  ])) {
    if (values[flag] === undefined) continue;
    let value;
    try {
      value = parseNonNegativeNumber(values[flag], `--${flag}`);
    } catch (e) {
      return bail(`${asCaught(e).message}\n${USAGE}`, 2);
    }
    if (value < min || value > max) {
      return bail(`--${flag} needs a number ${max === Infinity ? `of ${min} or more` : `from ${min} to ${max}`}.\n${USAGE}`, 2);
    }
    caveatThresholds[option] = value / divisor;
  }

  const confKeys = splitCsv(values['conf-keys']);
  if (confKeys !== undefined && confKeys.length === 0) {
    return bail(`--conf-keys needs at least one property name.\n${USAGE}`, 2);
  }
  // Compiled before any log is parsed so a bad pattern is a usage error, not a late crash.
  if (values['conf-redact-regex'] !== undefined) {
    try {
      buildEffectiveConf({ config: {} }, { userPattern: values['conf-redact-regex'] });
    } catch (e) {
      return bail(`--conf-redact-regex: ${asCaught(e).message}\n`, 2);
    }
  }

  let shsOpts;
  let baselineShsOpts;
  try {
    shsOpts = shsFetchOptions(values, 'shs', usingShs, fetchImpl);
    baselineShsOpts = shsFetchOptions(values, 'baseline-shs', values['baseline-shs-base-url'] !== undefined, fetchImpl);
  } catch (e) {
    return bail(`${asCaught(e).message}\n${USAGE}`, 2);
  }
  /** @type {import('@sparkforensics/core/node').BaselineSelection | undefined} */
  let baselineSelection;
  let baselineMissingForFlags = false;
  if (autoBaseline) {
    const [{ appId, attemptId }] = shsCandidates;
    try {
      baselineSelection = await findShsBaseline({ shsBaseUrl: /** @type {string} */ (values['shs-base-url']), appId, attemptId }, shsOpts);
    } catch (e) {
      process.stderr.write(`${values.redact ? redactedFailure('The candidate', EXIT.CANDIDATE_UNREADABLE) : asCaught(e).message}\n`);
      process.exitCode = EXIT.CANDIDATE_UNREADABLE;
      return;
    }
    const { baseline } = baselineSelection;
    if (values.redact) baselineSelection = redactBaselineSelection(baselineSelection);
    process.stderr.write(`${baselineSelection.reason}${baseline ? '' : ' Analyzing the run alone.'}\n`);
    if (baseline) {
      values['baseline-shs-base-url'] = baseline.shsBaseUrl;
      values['baseline-app-id'] = baseline.appId;
      values['baseline-attempt-id'] = baseline.attemptId;
      usingBaselineShs = true;
      usingBaseline = true;
    } else if (BASELINE_DEPENDENT_FLAGS.some((flag) => values[flag] !== undefined)) {
      process.stderr.write('A flag that requires a baseline was given, so the run is not checked against it.\n');
      baselineMissingForFlags = true;
    }
  }
  const loadBaseline = () => (usingBaselineShs
    ? fetchFromShs(/** @type {string} */ (values['baseline-shs-base-url']), /** @type {string} */ (values['baseline-app-id']), values['baseline-attempt-id'], autoBaseline ? shsOpts : baselineShsOpts, BASELINE_SHS_FLAG_BY_FIELD.attemptId)
    : collectRun(/** @type {string} */ (values.baseline)));

  if (multiLog) {
    const candidates = usingShs
      ? shsCandidates.map(({ appId, attemptId, name }) => ({
        name, load: () => fetchFromShs(/** @type {string} */ (values['shs-base-url']), appId, attemptId, shsOpts, `--app-id ${appId}:<attempt>`),
      }))
      : positionals.map((path) => ({ name: path, load: () => collectRun(path) }));
    return runMultiLog({
      candidates, loadBaseline, budgets, thresholds, intent,
      findingsFilter, redact: values.redact, outPath: values.out,
      confKeys, confRedactRegex: values['conf-redact-regex'], normalizePath, ignoreConf, noiseBand, caveatThresholds, configPatchPlatform,
    });
  }

  // The parsed logs; every branch below assigns them before they are read.
  let parsedCandidate;
  let parsedBaselineModel;
  try {
    if (usingShs || usingBaselineShs) {
      const [{ appId, attemptId }] = usingShs ? shsCandidates : [{}];
      const candidatePromise = unreadable(usingShs
        ? fetchFromShs(/** @type {string} */ (values['shs-base-url']), /** @type {string} */ (appId), attemptId, shsOpts, SHS_FLAG_BY_FIELD.attemptId)
        : collectRun(positionals[0]), EXIT.CANDIDATE_UNREADABLE);
      // An SHS fetch (network) and a local parse (disk) are independent, so run them concurrently.
      // Local+local below is CPU work on both sides, so collectRunPair uses a worker thread for it.
      if (usingBaseline) {
        const [candidateResult, baselineResult] = await Promise.allSettled([
          candidatePromise, unreadable(loadBaseline(), EXIT.BASELINE_UNREADABLE),
        ]);
        // The baseline's failure wins, as it does for local logs (exit 5 outranks 4).
        if (baselineResult.status === 'rejected') throw baselineResult.reason;
        if (candidateResult.status === 'rejected') throw candidateResult.reason;
        parsedCandidate = candidateResult.value;
        parsedBaselineModel = baselineResult.value.appModel;
      } else {
        parsedCandidate = await candidatePromise;
      }
    } else {
      if (usingBaseline) {
        // Two big logs parse in parallel (the smaller on a worker thread). The baseline is settled
        // first, so a batch with both logs unreadable reports the worse exit code (5).
        const { baseline, candidate } = await collectRunPair(/** @type {string} */ (values.baseline), positionals[0]);
        /** @param {PromiseSettledResult<CollectedRun>} result @param {number} exitCode */
        const settled = (result, exitCode) => unreadable(
          result.status === 'fulfilled' ? Promise.resolve(result.value) : Promise.reject(result.reason),
          exitCode,
        );
        parsedBaselineModel = (await settled(baseline, EXIT.BASELINE_UNREADABLE)).appModel;
        parsedCandidate = await settled(/** @type {PromiseSettledResult<CollectedRun>} */ (candidate), EXIT.CANDIDATE_UNREADABLE);
      } else {
        parsedCandidate = await unreadable(collectRun(positionals[0]), EXIT.CANDIDATE_UNREADABLE);
      }
    }
  } catch (e) {
    const exitCode = asCaught(e).exitCode ?? EXIT.INTERNAL;
    const role = exitCode === EXIT.BASELINE_UNREADABLE ? 'The baseline' : 'The candidate';
    process.stderr.write(`${values.redact ? redactedFailure(role, exitCode) : asCaught(e).message}\n`);
    process.exitCode = exitCode;
    return;
  }

  const { appModel: parsedModel, taskStore } = parsedCandidate;
  const run = analyzeRun(parsedModel, { thresholds });
  const { appModel } = run;

  if (exportHtmlDir !== undefined) {
    // The dashboard never tunes, so the export is the default-threshold analysis of the run.
    const tuned = tunedDetectors(thresholds) !== null;
    if (tuned) {
      process.stderr.write('--export-html: the exported dashboard uses the default detector thresholds; --thresholds applies to the report only.\n');
    }
    try {
      const exported = tuned ? analyzeRun(parsedModel) : run;
      await writeHtmlExport(exportHtmlDir, { ...exported, taskData: taskSnapshot(taskStore) }, { redact: values.redact ?? false });
    } catch (e) {
      process.stderr.write(`--export-html failed: ${asCaught(e).message}\n`);
      process.exitCode = EXIT.INTERNAL;
      return;
    }
  }

  let comparison;
  let comparisonJson;
  if (usingBaseline) {
    const baselineRun = analyzeRun(/** @type {AppModel} */ (parsedBaselineModel), { thresholds });
    // The builder applies --redact: stage names in the comparison carry raw Spark stage text,
    // which --redact promises to pseudonymize.
    ({ comparison, output: comparisonJson } = buildComparisonOutput(
      { label: 'baseline', ...baselineRun },
      { label: 'candidate', ...run },
      { redact: values.redact, normalizePath, ignoreConf, confRedactRegex: values['conf-redact-regex'], noiseBand, caveatThresholds, generator: generatorInfo() },
    ));
  }

  const { markdown, json, notesHidden } = buildEvidenceReport(appModel, {
    redact: values.redact, findingsFilter, markdown: values.format === 'md', thresholds, configPatchPlatform, intent,
  });
  const { results, violated, inconclusive } = evaluateBudgets({ appModel, catalog: comparedFindings(run), budgets, comparison, thresholds });
  let output;
  if (values.format === 'md') {
    output = comparison && comparisonJson ? `${markdown}${renderComparisonMarkdown(comparison, comparisonJson.verdict)}\n` : `${markdown}\n`;
  } else {
    const machineReadable = runOutputBlocks(appModel, {
      redact: values.redact, thresholds, confKeys, confRedactRegex: values['conf-redact-regex'],
      generator: generatorInfo(),
    });
    const envelope = cliEnvelope({ run: cliRunReport({ json, notesHidden }, machineReadable), comparison: comparisonJson, budgets: results, baselineSelection });
    output = `${JSON.stringify(envelope, null, 2)}\n`;
  }
  if (values.out) writeFileSync(values.out, output);
  else process.stdout.write(output);

  for (const r of results) {
    if (r.status === 'inconclusive') process.stderr.write(`[inconclusive] ${r.name}: ${r.detail}\n`);
    else if (r.status === 'violation') process.stderr.write(`[violation] ${r.name}: ${r.detail}\n`);
  }

  if (baselineMissingForFlags) process.exitCode = EXIT.BASELINE_UNREADABLE;
  else if (violated) process.exitCode = 1;
  else if (inconclusive) process.exitCode = 3;
  else process.exitCode = 0;
}

// Guarded so tests can import `main` without triggering a real invocation.
// A published install's bin is a node_modules/.bin/ symlink, so argv[1] must be
// realpath-resolved first; otherwise the guard never matches through the symlink
// and the CLI silently does nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
