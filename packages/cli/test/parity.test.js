import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { main } from '../bin/sparkforensics-analyze.mjs';
import { auditConfig, buildComparison, comparisonOutput } from '@sparkforensics/core/analysis';
import { createMcpServer, mcpToolEntries } from '@sparkforensics/core/mcp';
import { CLI_SUBCOMMANDS } from '@sparkforensics/core/node';
import { corpusLog } from '../../core/test/corpus-log.js';
import { analyzedRunFrom } from '../../core/test/fixtures/analyzed-run.js';
import { parseEnvelope, parseRun, parseNdjsonLines } from './envelope-helpers.js';

// Contract test: the CLI's JSON and the MCP tools must report the same run, comparison and budget
// results for the same logs, and the dashboard (which diffs two parsed runs with core's
// compareRuns, see src/App.tsx) the same comparison. It does not list fields: it flattens both
// outputs to key paths and diffs the key sets and every value, so a field added or dropped on one
// side alone fails here. A difference that is meant to stay goes in an allowlist below with its
// reason. Public corpus logs only.
const CORPUS = join(import.meta.dirname, '..', '..', '..', 'dev', 'log-corpus', 'logs', 'external');
const CORPUS_BASELINE = corpusLog('external/external-app-20161115172038-0000.ndjson');
// The tests that read it sit under describe.skipIf(!CORPUS_BASELINE), so it is a path there.
const BASELINE = /** @type {string} */ (CORPUS_BASELINE);
// Two runs of one generated workload, with and without a cached table: 5 stages against 4.
const GENERATED = join(import.meta.dirname, '..', '..', '..', 'dev', 'log-corpus', 'logs');
const REPLAN_BASELINE = join(GENERATED, 'pairwise-01.ndjson');
const REPLAN_CANDIDATE = join(GENERATED, 'pairwise-03.ndjson');
const CANDIDATES = [
  join(CORPUS, 'external-app-20161116163331-0000.ndjson'),
  join(CORPUS, 'external-application_1516285256255_0012.ndjson'),
];

/** @typedef {{ path: string | RegExp, only?: 'cli' | 'mcp' | 'differs', reason: string }} Allowed */

// ---- Allowlists of intentional differences. `path` is a key path ("a.b", "list[0].x") and covers
// everything under it. An entry that matches no difference fails the test, so the list cannot rot.

// CLI single-run JSON (`run`) against MCP diagnose_run with every `include`.
/** @type {Allowed[]} */
const RUN_REPORT_ALLOWED = [
  { path: 'schemaVersion', only: 'cli', reason: 'The CLI stamps its report with the evidence schema version; MCP tool results are not versioned.' },
  { path: 'generator', only: 'differs', reason: 'Each surface names its own package, version and core build.' },
  { path: 'runId', only: 'mcp', reason: 'MCP handle for the cached run, used by follow-up calls. A CLI call has no session.' },
  { path: 'runComplete', only: 'mcp', reason: 'Convenience copy of summary.outcome\'s end-of-run signal that MCP clients read without asking for the summary.' },
  { path: 'view', only: 'mcp', reason: 'Says which view the MCP tool answered in (compact or full). The CLI has one shape.' },
  { path: 'findingsOmitted', only: 'mcp', reason: 'Counts the findings a maxFindings limit left out. The CLI report has no such limit.' },
  { path: /^verdict\.steps\[\d+\]\.leadFinding(\.|\[|$)/, only: 'mcp', reason: 'Only the full view carries the lead finding row, which MCP adds to each step so the row is there when maxFindings or minBand leaves it out of `findings`; the compact view omits it. The CLI lists every finding.' },
];

// CLI `comparison` against MCP compare_runs.
/** @type {Allowed[]} */
const COMPARISON_ALLOWED = [
  { path: 'generator', only: 'differs', reason: 'Each surface names its own package, version and core build.' },
  { path: 'baselineRunId', only: 'mcp', reason: 'MCP run handles for the baseline and the candidate.' },
  { path: 'candidateRunId', only: 'mcp', reason: 'MCP run handles for the baseline and the candidate.' },
  { path: 'stagePairs', only: 'cli', reason: 'One row per paired stage can be large, so compare_runs returns it only with include: [\'stagePairs\']; the CLI always does. Checked equal with that include below.' },
];

// CLI NDJSON `budgets` against MCP evaluate_budgets `results`: nothing differs.
/** @type {Allowed[]} */
const BUDGETS_ALLOWED = [];

// ---- Generic diff.

/** @param {unknown} value @param {string} [path] @param {Map<string, unknown>} [out] */
function flatten(value, path = '', out = new Map()) {
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(path, []);
    value.forEach((item, i) => flatten(item, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) out.set(path, {});
    for (const key of keys) flatten(/** @type {Record<string, unknown>} */ (value)[key], path ? `${path}.${key}` : key, out);
  } else {
    out.set(path, value);
  }
  return out;
}

const covers = (/** @type {string | RegExp} */ prefix, /** @type {string} */ path) => (prefix instanceof RegExp
  ? prefix.test(path)
  : path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`));

// Returns the differences no allowlist entry explains, plus the entries that explained nothing.
/** @param {unknown} cli @param {unknown} mcp @param {Allowed[]} allowed */
function diffSurfaces(cli, mcp, allowed) {
  const a = flatten(cli);
  const b = flatten(mcp);
  /** @type {string[]} */
  const problems = [];
  const used = new Set();
  const explained = (/** @type {string} */ path, /** @type {'cli' | 'mcp' | 'differs'} */ kind) => {
    const entry = allowed.find((e) => covers(e.path, path) && (e.only === undefined || e.only === kind));
    if (entry) used.add(entry);
    return entry !== undefined;
  };
  for (const [path, value] of a) {
    if (!b.has(path)) { if (!explained(path, 'cli')) problems.push(`only in CLI: ${path}`); continue; }
    if (JSON.stringify(value) !== JSON.stringify(b.get(path)) && !explained(path, 'differs')) {
      problems.push(`differs: ${path} (CLI ${JSON.stringify(value)}, MCP ${JSON.stringify(b.get(path))})`);
    }
  }
  for (const path of b.keys()) {
    if (!a.has(path) && !explained(path, 'mcp')) problems.push(`only in MCP: ${path}`);
  }
  for (const entry of allowed) if (!used.has(entry)) problems.push(`allowlist entry matched nothing: ${entry.path}`);
  return problems;
}

// The MCP tool table decides which tools have a CLI twin; this file compares each twin's values.
describe('MCP tools and their CLI twins', () => {
  const COMPARED_HERE = new Set(['diagnose_run', 'get_run_summary', 'compare_runs', 'evaluate_budgets', 'get_finding_evidence', 'list_detectors']);

  it.each(mcpToolEntries().map((entry) => /** @type {const} */ ([entry.name, entry.cli])))('%s has a CLI twin this file compares, or says why it has none', (name, cli) => {
    if ('twin' in cli) {
      expect(cli.twin).toMatch(/^sparkforensics-analyze/);
      expect(COMPARED_HERE.has(name), `${name} names a CLI twin but no test here compares its values`).toBe(true);
    } else {
      expect(cli.none.trim(), `${name} has neither a CLI twin nor a reason`).not.toBe('');
      expect(COMPARED_HERE.has(name), `${name} has no CLI twin yet a test here compares it`).toBe(false);
    }
  });

  it('names an existing CLI subcommand where a twin is a subcommand', () => {
    const subcommands = new Set(CLI_SUBCOMMANDS.map((c) => c.name));
    for (const { cli } of mcpToolEntries()) {
      const twin = 'twin' in cli ? cli.twin : '';
      const [, word] = twin.split(' ');
      if (word && !word.startsWith('<') && !word.startsWith('-')) expect(subcommands.has(word), twin).toBe(true);
    }
  });
});

describe('diffSurfaces', () => {
  it('reports a key missing on either side and a value that differs', () => {
    expect(diffSurfaces({ a: 1, b: 2, c: [1] }, { a: 1, b: 3, d: 4 }, [])).toEqual([
      'differs: b (CLI 2, MCP 3)', 'only in CLI: c[0]', 'only in MCP: d',
    ]);
  });

  it('accepts an allowlisted difference and rejects an allowlist entry that explains nothing', () => {
    expect(diffSurfaces({ a: 1 }, { a: 1, x: { y: 1 } }, [{ path: 'x', only: 'mcp', reason: 'r' }])).toEqual([]);
    expect(diffSurfaces({ a: 1 }, { a: 1 }, [{ path: 'x', only: 'mcp', reason: 'r' }])).toEqual(['allowlist entry matched nothing: x']);
  });
});

// ---- Surfaces.

/** @param {string[]} argv */
async function cliOutput(argv) {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const previous = process.exitCode;
  try {
    await main(argv);
    return { stdout: out.mock.calls.map(([c]) => c).join(''), stderr: err.mock.calls.map(([c]) => c).join(''), exitCode: process.exitCode };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previous;
  }
}

const cliJson = async (/** @type {string[]} */ argv) => JSON.parse((await cliOutput(argv)).stdout);
const cliRun = async (/** @type {string[]} */ argv) => parseRun((await cliOutput(argv)).stdout);
const cliEnvelope = async (/** @type {string[]} */ argv) => parseEnvelope((await cliOutput(argv)).stdout);
const cliLines = async (/** @type {string[]} */ argv) => parseNdjsonLines((await cliOutput(argv)).stdout);

// The block the MCP server reports; the CLI reads its own package.json.
const MCP_GENERATOR = { name: 'sparkforensics-mcp', version: '0.0.0-test', buildId: 'test' };

/** @type {Client} */
let mcp;
beforeAll(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ generator: MCP_GENERATOR }).connect(serverTransport);
  mcp = new Client({ name: 'parity-test', version: '1.0.0' });
  await mcp.connect(clientTransport);
});
afterAll(async () => { await mcp?.close(); });

/** @param {string} name @param {Record<string, unknown>} args */
async function mcpCall(name, args) {
  const result = await mcp.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${/** @type {{ text: string }[]} */ (result.content)[0].text}`);
  // The in-memory transport skips the JSON step stdio does, which drops undefined-valued keys.
  return JSON.parse(JSON.stringify(result.structuredContent));
}

// What the dashboard does: parse both runs, analyze, diff the two snapshots.
/** @param {string} baselinePath @param {string} candidatePath */
async function dashboardComparison(baselinePath, candidatePath) {
  const prepare = async (/** @type {string} */ path) => {
    const { appModel, catalog } = await analyzedRunFrom(path);
    return { appModel, catalog, configFindings: auditConfig(appModel.app, appModel.stages) };
  };
  const [base, cand] = await Promise.all([prepare(baselinePath), prepare(candidatePath)]);
  return buildComparison({ label: 'baseline', ...base }, { label: 'candidate', ...cand });
}

const INCLUDE_ALL = ['summary', 'evidenceAvailability', 'detectors'];

// The fields of the comparison block (stage pairs and the run-time coverage they feed).
/** @type {(keyof NonNullable<import('@sparkforensics/core/node').CliEnvelope['comparison']>)[]} */
const COMPARISON_BLOCK_FIELDS = [
  'comparisonSchemaVersion', 'stagePairs', 'unmatched', 'replanned', 'bookkeepingStageIds', 'runtimeCoverage',
  'executionAlignment', 'comparability',
];
// compare_runs leaves stagePairs out unless asked (see COMPARISON_ALLOWED).
const MCP_DEFAULT_FIELDS = COMPARISON_BLOCK_FIELDS.filter((f) => f !== 'stagePairs');

describe.skipIf(!CORPUS_BASELINE)('CLI, MCP and dashboard parity on public corpus logs', () => {
  describe.each(CANDIDATES)('%s', (candidate) => {
    it.each([[false], [true]])('reports the same run (redact: %s) through the CLI and diagnose_run', async (redact) => {
      const cli = await cliRun([candidate, '--format', 'json', ...(redact ? ['--redact'] : [])]);
      const viaMcp = await mcpCall('diagnose_run', { source: { path: candidate }, include: INCLUDE_ALL, redact, view: 'full' });

      // Sanity: the blocks the MCP default view gained are really compared.
      expect(Object.keys(cli)).toEqual(expect.arrayContaining(['writeTargets', 'metrics', 'effectiveConf']));
      expect(diffSurfaces(cli, viaMcp, RUN_REPORT_ALLOWED)).toEqual([]);
    });

    it.each(['spark-submit', 'glue', 'emr-serverless'])('renders the same %s config patch through the CLI and diagnose_run', async (platform) => {
      const cli = await cliRun([candidate, '--format', 'json', '--config-patch', platform]);
      const viaMcp = await mcpCall('diagnose_run', { source: { path: candidate }, configPatchPlatform: platform });
      expect(cli.configPatch.rendered?.platform).toBe(platform);
      expect(viaMcp.configPatch).toEqual(cli.configPatch);
    });

    it('reports the run summary figures the CLI report states', async () => {
      const cli = await cliRun([candidate, '--format', 'json']);
      const summary = await mcpCall('get_run_summary', { source: { path: candidate } });
      const { outcome, runShape, stageCount, jobCount, sqlExecutionCount, skippedLines } = cli.summary;
      expect(summary).toMatchObject({ ...outcome, runShape, stageCount, jobCount, sqlExecutionCount, skippedLines });
    });

    it('returns the finding row the CLI report lists, evidence included', async () => {
      const cli = await cliRun([candidate, '--format', 'json']);
      const [row] = cli.findings;
      expect(row, 'the corpus log has a finding to drill into').toBeDefined();
      const viaMcp = await mcpCall('get_finding_evidence', { source: { path: candidate }, findingId: row.id });
      expect(viaMcp.finding).toEqual(row);
    });

    it('returns writeTargets and the metrics totals in diagnose_run\'s default view, and the rest on request', async () => {
      const viaMcp = await mcpCall('diagnose_run', { source: { path: candidate } });
      expect(viaMcp.view).toBe('compact');
      expect(Object.keys(viaMcp)).toEqual(expect.arrayContaining(['writeTargets', 'metrics']));
      expect(viaMcp).not.toHaveProperty('effectiveConf');
      expect(viaMcp.metrics).not.toHaveProperty('stages');
      const asked = await mcpCall('diagnose_run', { source: { path: candidate }, include: ['stages', 'effectiveConf'] });
      expect(asked.metrics).toHaveProperty('stages');
      expect(asked).toHaveProperty('effectiveConf');
    });

    it('lists in the compact view the same findings, blocks and keys as the full view', async () => {
      const compact = await mcpCall('diagnose_run', { source: { path: candidate } });
      const full = await mcpCall('diagnose_run', { source: { path: candidate }, view: 'full' });
      for (const block of ['recommendations', 'writeTargets', 'runComplete', 'runId']) {
        expect(compact[block]).toEqual(full[block]);
      }
      const metricTotals = { ...full.metrics };
      delete metricTotals.stages;
      expect(compact.metrics).toEqual(metricTotals);
      const withoutLead = (/** @type {{ leadFinding?: unknown }[]} */ steps) => steps.map((step) => ({ ...step, leadFinding: undefined }));
      expect(withoutLead(compact.verdict.steps)).toEqual(withoutLead(full.verdict.steps));
      expect(compact.findings).toHaveLength(full.findings.length);
      compact.findings.forEach((/** @type {Record<string, unknown>} */ row, /** @type {number} */ i) => {
        // Every compact field is the full row's own.
        for (const [field, value] of Object.entries(row)) expect(full.findings[i][field]).toEqual(value);
        expect(row.rankImpactMs === null || typeof row.rankImpactMs === 'number').toBe(true);
        expect(row.key).toEqual(expect.any(String));
      });
      // One finding is one key in the CLI report too.
      const cliFindings = (await cliRun([candidate, '--format', 'json'])).findings;
      expect(compact.findings.map((/** @type {{ key: string }} */ f) => f.key)).toEqual(cliFindings.map((f) => f.key));
      // The CLI report, the full view and the compact view list one ranking figure per finding.
      expect(cliFindings.map((f) => f.rankImpactMs)).toEqual(full.findings.map((/** @type {{ rankImpactMs: unknown }} */ f) => f.rankImpactMs));
      expect(cliFindings.map((f) => f.rankImpactMs)).toEqual(compact.findings.map((/** @type {{ rankImpactMs: unknown }} */ f) => f.rankImpactMs));
    });

    it.each([[false], [true]])('reports the same comparison (redact: %s) through the CLI and compare_runs', async (redact) => {
      const flags = redact ? ['--redact'] : [];
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson', ...flags]);
      const single = await cliEnvelope([candidate, '--baseline', BASELINE, '--format', 'json', ...flags]);
      const viaMcp = await mcpCall('compare_runs', { sourceA: { path: BASELINE }, sourceB: { path: candidate }, redact });

      expect(line.comparison?.metrics.find((m) => m.key === 'wallClock')).toMatchObject({ baseline: expect.any(Number), candidate: expect.any(Number) });
      expect(diffSurfaces(line.comparison, viaMcp, COMPARISON_ALLOWED)).toEqual([]);
      // The two CLI outputs carry the same run, comparison and budgets.
      expect(single).toEqual({ schemaVersion: line.schemaVersion, run: line.run, comparison: line.comparison, budgets: line.budgets });
      expect(viaMcp).not.toHaveProperty('runIdA');
      expect(viaMcp).not.toHaveProperty('runIdB');
      expect(viaMcp).not.toHaveProperty('metricDeltas');
      expect(viaMcp).not.toHaveProperty('findingsDelta');
    });

    // Every field of the comparison block, on both surfaces and in the dashboard's compareRuns.
    it('reports every stage-pair field on the CLI, compare_runs and the dashboard', async () => {
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson']);
      const viaMcp = await mcpCall('compare_runs', { sourceA: { path: BASELINE }, sourceB: { path: candidate }, include: ['stagePairs'] });
      const viaMcpDefault = await mcpCall('compare_runs', { sourceA: { path: BASELINE }, sourceB: { path: candidate } });
      const dashboard = JSON.parse(JSON.stringify(comparisonOutput(await dashboardComparison(BASELINE, candidate), 'full', line.comparison?.generator)));
      for (const surface of [line.comparison, viaMcp, dashboard]) {
        expect(Object.keys(surface)).toEqual(expect.arrayContaining(COMPARISON_BLOCK_FIELDS));
        expect(surface.comparisonSchemaVersion).toBe(1);
        expect(Array.isArray(surface.replanned)).toBe(true);
        expect(surface.executionAlignment).toEqual({
          baseExecutions: expect.any(Number), candExecutions: expect.any(Number), pairedExecutions: expect.any(Number),
          bounded: expect.any(Boolean), agreement: expect.toBeOneOf([null, expect.any(Number)]), accepted: expect.any(Boolean),
        });
        expect(surface.confidence).toMatch(/^(ok|low|insufficient)$/);
      }
      for (const field of COMPARISON_BLOCK_FIELDS) expect(viaMcp[field]).toEqual(line.comparison?.[field]);
      // The default MCP view carries every other field and leaves only stagePairs out.
      expect(Object.keys(viaMcpDefault)).toEqual(expect.arrayContaining(MCP_DEFAULT_FIELDS));
      expect(viaMcpDefault).not.toHaveProperty('stagePairs');
      for (const field of MCP_DEFAULT_FIELDS) expect(viaMcpDefault[field]).toEqual(line.comparison?.[field]);
      // The corpus pair may share no stage: the shape of a pair is read from a run against itself.
      const [self] = await cliLines([BASELINE, '--baseline', BASELINE, '--format', 'ndjson']);
      expect(self.comparison?.stagePairs?.[0]).toEqual({
        pairId: expect.any(String), baseStageIds: expect.any(Array), candStageIds: expect.any(Array),
        quality: 'exact', score: 1, deltas: expect.any(Object), stageLabel: expect.any(String),
      });
      expect(Object.keys(self.comparison?.stagePairs?.[0].deltas ?? {})).toEqual([
        'executorRunTime', 'executorCpuTime', 'memoryBytesSpilled', 'diskBytesSpilled',
        'inputBytes', 'outputBytes', 'shuffleReadBytes', 'shuffleWriteBytes',
      ]);
    });

    it('applies --normalize-path and normalizePath the same way', async () => {
      const patterns = ['/staging/[A-Za-z0-9]+/', 'unused-pattern-[0-9]+'];
      const flags = patterns.flatMap((p) => ['--normalize-path', p]);
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson', ...flags]);
      const viaMcp = await mcpCall('compare_runs', { sourceA: { path: BASELINE }, sourceB: { path: candidate }, normalizePath: patterns });
      expect(diffSurfaces(line.comparison, viaMcp, COMPARISON_ALLOWED)).toEqual([]);
    });

    it('applies --ignore-conf, --noise-band-pct and their MCP inputs the same way', async () => {
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson', '--ignore-conf', '^spark\\.sql\\.', '--ignore-conf', 'unused', '--noise-band-pct', '10']);
      const viaMcp = await mcpCall('compare_runs', {
        sourceA: { path: BASELINE }, sourceB: { path: candidate }, ignoreConf: ['^spark\\.sql\\.', 'unused'], noiseBand: 0.1,
      });
      expect(diffSurfaces(line.comparison, viaMcp, COMPARISON_ALLOWED)).toEqual([]);
      expect(line.comparison?.comparability.noiseBand).toBe(0.1);
      expect(line.comparison?.comparability.conf.differences.some((d) => d.key.startsWith('spark.sql.'))).toBe(false);
      expect(line.comparison?.metrics.every((m) => typeof m.withinNoise === 'boolean')).toBe(true);
    });

    it('applies the caveat threshold flags and their MCP inputs the same way', async () => {
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson', '--executor-ratio', '3', '--unmatched-stages-pct', '50', '--task-count-change-pct', '10']);
      const viaMcp = await mcpCall('compare_runs', {
        sourceA: { path: BASELINE }, sourceB: { path: candidate }, executorRatio: 3, unmatchedShare: 0.5, taskCountChange: 0.1,
      });
      expect(diffSurfaces(line.comparison, viaMcp, COMPARISON_ALLOWED)).toEqual([]);
    });

    it('reports the same comparison as the dashboard\'s compareRuns', async () => {
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson']);
      expect(line.comparison).toEqual(JSON.parse(JSON.stringify(comparisonOutput(await dashboardComparison(BASELINE, candidate), 'full', line.comparison?.generator))));
    });

    // A pair whose runs differ in stage count under one execution (a cached and an uncached join): the
    // stages the aligner leaves over are a replanned group, and every surface carries the same group.
    it('reports a replanned group the same on the CLI, compare_runs and the dashboard', async () => {
      const [line] = await cliLines([REPLAN_CANDIDATE, '--baseline', REPLAN_BASELINE, '--format', 'ndjson']);
      const viaMcp = await mcpCall('compare_runs', { sourceA: { path: REPLAN_BASELINE }, sourceB: { path: REPLAN_CANDIDATE }, include: ['stagePairs'] });
      const dashboard = JSON.parse(JSON.stringify(comparisonOutput(await dashboardComparison(REPLAN_BASELINE, REPLAN_CANDIDATE), 'full', line.comparison?.generator)));
      expect(line.comparison?.replanned).toHaveLength(1);
      expect(Object.keys(line.comparison?.replanned[0] ?? {})).toEqual([
        'baseExecutionId', 'candExecutionId', 'baseStageIds', 'candStageIds', 'deltas',
      ]);
      expect(diffSurfaces(line.comparison, viaMcp, COMPARISON_ALLOWED.filter((a) => a.path !== 'stagePairs'))).toEqual([]);
      expect(dashboard).toEqual(line.comparison);
    });

    it('reports the run of a comparison as the same run report', async () => {
      const [line] = await cliLines([candidate, '--baseline', BASELINE, '--format', 'ndjson']);
      expect(line.run).toEqual(await cliRun([candidate, '--format', 'json']));
    });

    // Budgets carry no stage text, so redaction cannot move them: the CLI budgets the redacted
    // comparison and MCP has no redact input. Core's mcp-tools test shows it with host tokens.
    it.each([[false], [true]])('reports the same budget results (redact: %s) through the CLI and evaluate_budgets', async (redact) => {
      const [line] = await cliLines([
        candidate, '--baseline', BASELINE, '--format', 'ndjson',
        '--regression-budget', 'wallClock:5', '--regression-budget', 'gcTime:5', '--regression-budget', 'taskCount:5',
        '--fail-on-introduced', 'all', '--max-runtime', '1000000000', '--max-skew', '1', '--min-efficiency', '99',
        ...(redact ? ['--redact'] : []),
      ]);
      const viaMcp = await mcpCall('evaluate_budgets', {
        source: { path: BASELINE }, sourceB: { path: candidate },
        regressionBudgets: [{ metric: 'wallClock', maxPct: 5 }, { metric: 'gcTime', maxPct: 5 }, { metric: 'taskCount', maxPct: 5 }],
        failOnIntroduced: 'all', maxRuntimeMs: 1000000000, maxSkewRatio: 1, minEfficiencyPct: 99,
      });

      expect(line.budgets.filter((r) => r.name === 'max-regression').map((r) => r.metric)).toEqual(['wallClock', 'gcTime', 'taskCount']);
      // The CLI lists absolute budgets first, then regression; MCP evaluates in the same order.
      expect(diffSurfaces(line.budgets, viaMcp.results, BUDGETS_ALLOWED)).toEqual([]);
      expect(viaMcp.violated).toBe(line.exitCode === 1);
      expect(viaMcp.inconclusive).toBe(line.budgets.some((r) => r.status === 'inconclusive'));
    });
  });

  // Stage budgets read `stagePairs` from the shared builder, so both surfaces must give the same
  // results for the same logs, whatever the pairs and qualities are.
  it.each([
    [['--stage-regression-budget', 'executorRunTime:0'], { stageRegressionBudgets: [{ metric: 'executorRunTime', maxPct: 0 }] }],
    [['--stage-regression-budget', 'executorRunTime:0', '--stage-regression-budget', 'diskBytesSpilled:50', '--stage-quality', 'exact,structural,aligned'],
      { stageRegressionBudgets: [{ metric: 'executorRunTime', maxPct: 0 }, { metric: 'diskBytesSpilled', maxPct: 50 }], stageQualities: ['exact', 'structural', 'aligned'] }],
  ])('reports the same stage budget results (%j) through the CLI and evaluate_budgets', async (flags, mcpBudgets) => {
    const [line] = await cliLines([REPLAN_CANDIDATE, '--baseline', REPLAN_BASELINE, '--format', 'ndjson', ...flags]);
    const viaMcp = await mcpCall('evaluate_budgets', { source: { path: REPLAN_BASELINE }, sourceB: { path: REPLAN_CANDIDATE }, ...mcpBudgets });
    expect(line.budgets.every((r) => r.name === 'max-stage-regression' || r.name === 'no-failed-jobs')).toBe(true);
    expect(diffSurfaces(line.budgets, viaMcp.results, BUDGETS_ALLOWED)).toEqual([]);
    expect(viaMcp.violated).toBe(line.exitCode === 1);
  });

  it('refuses a malformed stage budget, and one without --baseline, with a usage error', async () => {
    const unknown = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--stage-regression-budget', 'wallClock:10']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toMatch(/unknown paired-stage metric "wallClock"/);
    const neutral = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--stage-regression-budget', 'inputBytes:10']);
    expect(neutral.exitCode).toBe(2);
    expect(neutral.stderr).toMatch(/"inputBytes" measures workload volume/);
    await expect(mcpCall('evaluate_budgets', {
      source: { path: BASELINE }, sourceB: { path: CANDIDATES[0] }, stageRegressionBudgets: [{ metric: 'outputBytes', maxPct: 10 }],
    })).rejects.toThrow(/"outputBytes" measures workload volume/);
    const quality = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--stage-quality', 'exact']);
    expect(quality.exitCode).toBe(2);
    expect(quality.stderr).toMatch(/--stage-quality requires --stage-regression-budget/);
    const withoutBaseline = await cliOutput([CANDIDATES[0], '--stage-regression-budget', 'executorRunTime:10']);
    expect(withoutBaseline.exitCode).toBe(2);
    expect(withoutBaseline.stderr).toMatch(/require --baseline/);
    await expect(mcpCall('evaluate_budgets', {
      source: { path: BASELINE }, sourceB: { path: CANDIDATES[0] }, stageQualities: ['exact'],
    })).rejects.toThrow(/stageQualities requires stageRegressionBudgets/);
  });

  it('refuses an invalid --normalize-path, and one without --baseline, with a usage error', async () => {
    const invalid = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--normalize-path', '(unclosed']);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toMatch(/--normalize-path: Normalize pattern "\(unclosed" is not a valid regular expression/);
    expect(invalid.stdout).toBe('');

    const withoutBaseline = await cliOutput([CANDIDATES[0], '--normalize-path', 'x']);
    expect(withoutBaseline.exitCode).toBe(2);
    expect(withoutBaseline.stderr).toMatch(/--normalize-path require --baseline/);

    await expect(mcpCall('compare_runs', {
      sourceA: { path: BASELINE }, sourceB: { path: CANDIDATES[0] }, normalizePath: ['(unclosed'],
    })).rejects.toThrow(/normalizePath: Normalize pattern/);
  });

  it('refuses an invalid --ignore-conf or --noise-band-pct, and either without --baseline, with a usage error', async () => {
    const invalid = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--ignore-conf', '(unclosed']);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stderr).toMatch(/--ignore-conf: Ignore pattern "\(unclosed" is not a valid regular expression/);
    for (const band of ['101', 'abc', ' ']) {
      const bad = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--noise-band-pct', band]);
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toMatch(/--noise-band-pct needs a number from 0 to 100/);
    }
    for (const [flag, value, message] of /** @type {[string, string, RegExp][]} */ ([
      ['--executor-ratio', '0.5', /--executor-ratio needs a number of 1 or more/],
      ['--unmatched-stages-pct', '101', /--unmatched-stages-pct needs a number from 0 to 100/],
      ['--task-count-change-pct', 'abc', /--task-count-change-pct needs a non-negative decimal number/],
    ])) {
      const bad = await cliOutput([CANDIDATES[0], '--baseline', BASELINE, flag, value]);
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toMatch(message);
    }
    for (const flag of [['--ignore-conf', 'x'], ['--noise-band-pct', '5'], ['--executor-ratio', '2']]) {
      const withoutBaseline = await cliOutput([CANDIDATES[0], ...flag]);
      expect(withoutBaseline.exitCode).toBe(2);
      expect(withoutBaseline.stderr).toMatch(/--task-count-change-pct\/--normalize-path require --baseline/);
    }
    await expect(mcpCall('compare_runs', {
      sourceA: { path: BASELINE }, sourceB: { path: CANDIDATES[0] }, ignoreConf: ['(unclosed'],
    })).rejects.toThrow(/ignoreConf: Ignore pattern/);
  });

  it('keeps the stderr line and exit code the operator reads for a violated budget', async () => {
    const { stderr, exitCode } = await cliOutput([
      CANDIDATES[0], '--baseline', BASELINE, '--format', 'json', '--fail-on-introduced', 'all', '--max-runtime', '1',
    ]);
    expect(stderr).toMatch(/^\[violation\] max-runtime: .+$/m);
    expect(exitCode).toBe(1);
  });

  describe('tuned thresholds in Markdown', () => {
    /** @type {string} */
    let dir;
    /** @type {string} */
    let thresholdsPath;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'sparkforensics-parity-'));
      thresholdsPath = join(dir, 'thresholds.json');
      writeFileSync(thresholdsPath, JSON.stringify({ skew: { ratioWarn: 2 } }));
    });
    afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

    // The CLI names the tuned run in its report section, and compare_runs (which has no report
    // section) in its comparison section: one note on each surface, never two.
    it('names the tuned thresholds once on the CLI and once in compare_runs', async () => {
      const note = /^- Tuned thresholds( \(both runs\))?: skew ratioWarn 2/gm;
      const cli = (await cliOutput([CANDIDATES[0], '--baseline', BASELINE, '--format', 'md', '--thresholds', thresholdsPath])).stdout;
      expect(cli.match(note)).toHaveLength(1);

      const tuned = createMcpServer({ thresholds: { skew: { ratioWarn: 2 } }, generator: MCP_GENERATOR });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await tuned.connect(serverTransport);
      const client = new Client({ name: 'parity-test-tuned', version: '1.0.0' });
      await client.connect(clientTransport);
      try {
        const result = await client.callTool({
          name: 'compare_runs', arguments: { sourceA: { path: BASELINE }, sourceB: { path: CANDIDATES[0] }, format: 'md' },
        });
        expect(/** @type {{ text: string }[]} */ (result.content)[0].text.match(note)).toHaveLength(1);
      } finally {
        await client.close();
      }
    });
  });
});

// `detectors` and `list_detectors` are two views of one catalog builder, so one list reads the same
// on both. No log is read, so this suite needs no corpus.
describe('detectors command and list_detectors tool', () => {
  it.each([
    [[], {}],
    [['--type', 'skew'], { type: 'skew' }],
  ])('report the same records for %j', async (flags, args) => {
    const cli = await cliJson(['detectors', ...flags]);
    expect(cli.count).toBe(cli.detectors.length);
    expect(cli.count).toBeGreaterThan(0);
    expect(diffSurfaces(cli, await mcpCall('list_detectors', args), [])).toEqual([]);
  });
});
