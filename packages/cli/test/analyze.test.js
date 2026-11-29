import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { collectRun } from '@sparkforensics/core/cli';
import { deriveEvidenceAvailability } from '@sparkforensics/core/view-model';
import { buildEvidenceReport, toFindingsFilter } from '@sparkforensics/core/analysis';
import { main } from '../bin/sparkforensics-analyze.mjs';
// tests/helpers/ stays at the repo root because packages/core/test/mcp-tools.test.js
// shares this same fixture helper.
import { denyNetwork } from '../../../tests/helpers/deny-network.js';
import { shsZipFetch, historyServerZip } from '../../../tests/helpers/shs-fixtures.js';
import { packAndInstall, installedPackageNames } from '../../../tests/helpers/pack-and-install.js';
import { parseEnvelope, parseRun, parseNdjsonLines } from './envelope-helpers.js';
import { corpusLog } from '../../core/test/corpus-log.js';

// Regression coverage for the published `sparkforensics-analyze` bin, not just
// in-process `main()`: packs the real packages/cli tarball (running prepack ->
// vendor-core.mjs) and installs it once for the suite. This exercises
// vendor-core/ and the `files` allowlist; a direct `node bin/...mjs` spawn
// wouldn't catch a broken standalone install.
const packageDir = process.cwd();
/** @type {string[]} */
const cleanupDirs = [];
/** @type {string} */
let binPath;

beforeAll(() => {
  binPath = packAndInstall(packageDir, 'sparkforensics-analyze', cleanupDirs);
}, 30000);

afterAll(() => {
  rmSync(join(packageDir, 'vendor-core'), { recursive: true, force: true });
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

/** @param {string[]} args */
function runCli(args) {
  const { stdout, stderr, status } = spawnSync(binPath, args, { encoding: 'utf8' });
  return { stdout, stderr, status };
}

function ndjsonWithSkew({ dataTail = false } = {}) {
  // One stage with 10 tasks: 9 fast (100ms) + 1 slow (2000ms). No task reads data, so the tail has
  // no measured cause and is a straggler; with dataTail the slow task reads 20x the data => skew.
  const input = (/** @type {number} */ mib) => (dataTail ? { 'Input Metrics': { 'Bytes Read': mib * 1048576, 'Records Read': mib * 1000 } } : {});
  const lines = [
    '{"Event":"SparkListenerApplicationStart","App ID":"app-parity","App Name":"t","Timestamp":0}',
    '{"Event":"SparkListenerStageSubmitted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10}}',
  ];
  for (let i = 0; i < 9; i++) {
    lines.push(JSON.stringify({
      Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
      // Real Spark TaskInfo JSON always serializes Failed and Killed together,
      // so include both to validate against SparkEventSchema like a real log.
      'Task Info': { 'Task ID': i, 'Launch Time': 0, 'Finish Time': 100, Failed: false, Killed: false, Speculative: false },
      'Task Metrics': { 'Executor Run Time': 100, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0, ...input(1) },
    }));
  }
  lines.push(JSON.stringify({
    Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
    'Task Info': { 'Task ID': 9, 'Launch Time': 0, 'Finish Time': 2000, Failed: false, Killed: false, Speculative: false },
    'Task Metrics': { 'Executor Run Time': 2000, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0, ...input(20) },
  }));
  lines.push('{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10,"Completion Time":2000}}');
  lines.push('{"Event":"SparkListenerApplicationEnd","Timestamp":2000}');
  return `${lines.join('\n')}\n`;
}

// Captures a `main()` in-process run: mocks stdout/stderr and restores
// process.exitCode so it doesn't leak into the vitest process. Imports `main`
// directly (for in-process fetchImpl mocking), not through the packed tarball.
/** @param {string[]} argv @param {{ fetchImpl?: typeof fetch }} [mainOpts] */
async function runMainInProcess(argv, mainOpts) {
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(argv, mainOpts);
    const status = process.exitCode;
    const stdout = stdoutSpy.mock.calls.map(([chunk]) => chunk).join('');
    const stderr = stderrSpy.mock.calls.map(([chunk]) => chunk).join('');
    return { status, stdout, stderr };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = previousExitCode;
  }
}

describe('sparkforensics-analyze CLI', () => {
  it('installs with no dependencies and ships the license notices of what it bundles', () => {
    expect(installedPackageNames(binPath)).toEqual(['sparkforensics-cli']);
    const licenses = readFileSync(join(dirname(dirname(binPath)), 'sparkforensics-cli', 'THIRD-PARTY-LICENSES.txt'), 'utf8');
    expect(licenses).toMatch(/^zod@\S+ \(MIT\)$/m);
  });


  it('reports Delta MERGE, UPDATE and DELETE targets of a log whose command nodes are bare', () => {
    const log = join(process.cwd(), '..', 'core', 'test', 'fixtures', 'delta-write-events.ndjson');
    const { stdout } = runCli([log]);
    const { writes } = parseRun(stdout).writeTargets;
    expect(writes.map(({ sqlExecutionId, command, kind, target }) => [sqlExecutionId, command, kind, target])).toEqual([
      [3, 'MergeIntoCommand', 'table', 'db.t_sql_merge'],
      [10, 'DeltaMerge', 'path', 'hdfs://nn/sandbox/db.db/t_api_one'],
      [22, 'DeltaMerge', 'path', 'hdfs://nn/sandbox/db.db/t_api_two'],
      [40, 'UpdateCommand', 'table', 'db.t_update'],
      [41, 'DeleteCommand', 'table', 'db.t_delete'],
      [50, 'MergeIntoCommand', 'table', 'db.t_cmd_one'],
      [52, 'MergeIntoCommand', 'table', 'db.t_cmd_two'],
      [60, 'AppendDataExecV1', 'table', 'db.t_append'],
      [62, 'OverwriteByExpressionExecV1', 'table', 'db.t_overwrite'],
      [64, 'AtomicCreateTableAsSelect', 'unqualifiedTable', 'db.t_ctas'],
      [65, 'AppendDataExecV1', 'unqualifiedTable', 'db.t_ctas'],
    ]);
  });

  it('keeps an execution visible when its start event is too deep to validate or cut off at the end of the log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-writes-skipped-'));
    const path = join(dir, 'eventlog');
    const start = 'org.apache.spark.sql.execution.ui.SparkListenerSQLExecutionStart';
    // A plan deeper than the parser's 500-node limit fails validation and is skipped whole.
    /** @type {{ nodeName: string, simpleString: string, children: object[], metrics: object[] }} */
    let deep = { nodeName: 'Execute InsertIntoHadoopFsRelationCommand', simpleString: 'Execute InsertIntoHadoopFsRelationCommand /prod/t, false, Parquet', children: [], metrics: [] };
    for (let i = 0; i < 600; i++) deep = { nodeName: 'Project', simpleString: 'Project', children: [deep], metrics: [] };
    const cutOff = JSON.stringify({ Event: start, executionId: 2, time: 2, sparkPlanInfo: { nodeName: 'X', simpleString: 'Execute InsertIntoHadoopFsRelationCommand /prod/u', children: [], metrics: [] } });
    writeFileSync(path, [
      '{"Event":"SparkListenerApplicationStart","App ID":"app-skipped","App Name":"t","Timestamp":0}',
      JSON.stringify({ Event: start, executionId: 1, time: 1, sparkPlanInfo: deep }),
      cutOff.slice(0, cutOff.length - 40),
    ].join('\n'));
    try {
      const { stdout, status } = runCli([path]);
      // Skipped lines make the run's evidence inconclusive (exit 3), not a pass.
      expect(status).toBe(3);
      const { writeTargets } = parseRun(stdout);
      expect(writeTargets.writes).toEqual([]);
      expect(writeTargets.executionsWithoutPlan).toEqual([
        { sqlExecutionId: 1, reason: 'unreadableStart' },
        { sqlExecutionId: 2, reason: 'unreadableStart' },
      ]);
      expect(writeTargets.skippedLines).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports SQL write targets in the JSON output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-writes-'));
    const path = join(dir, 'eventlog');
    const write = (/** @type {number} */ id, /** @type {string} */ nodeName, /** @type {string} */ simpleString, /** @type {object[]} */ metrics = []) => JSON.stringify({
      Event: 'org.apache.spark.sql.execution.ui.SparkListenerSQLExecutionStart', executionId: id, time: id,
      sparkPlanInfo: { nodeName, simpleString, children: [], metrics },
    });
    writeFileSync(path, [
      '{"Event":"SparkListenerApplicationStart","App ID":"app-writes","App Name":"t","Timestamp":0}',
      write(1, 'Execute InsertIntoHadoopFsRelationCommand', 'Execute InsertIntoHadoopFsRelationCommand /sandbox/out, false, Parquet, [path=/sandbox/out], Append, [a, ... 3 more fields]'),
      write(2, 'Execute InsertIntoHadoopFsRelationCommand', 'Execute InsertIntoHadoopFsRelationCommand /sandbox/out/cut'),
      write(3, 'AppendData', 'AppendData IcebergWrite(table=cat.sandbox.t, format=PARQUET)'),
      // Execution 4 never ends (a cut-off log), so its plan is not in the model.
      write(4, 'Execute InsertIntoHadoopFsRelationCommand', 'Execute InsertIntoHadoopFsRelationCommand /elsewhere, false, Parquet'),
      ...[1, 2, 3].map((id) => JSON.stringify({
        Event: 'org.apache.spark.sql.execution.ui.SparkListenerSQLExecutionEnd', executionId: id, time: 20 + id,
      })),
      '{"Event":"SparkListenerApplicationEnd","Timestamp":10}',
    ].join('\n'));
    try {
      const { stdout, status } = runCli([path]);
      expect(status).toBe(0);
      const { writeTargets } = parseRun(stdout);
      expect(writeTargets.executionsWithoutPlan).toEqual([{ sqlExecutionId: 4, reason: 'noPlan' }]);
      expect(writeTargets.skippedLines).toBe(0);
      expect(writeTargets.writes.map((w) => [w.sqlExecutionId, w.command, w.kind, w.target, w.outputRows])).toEqual([
        [1, 'InsertIntoHadoopFsRelationCommand', 'path', '/sandbox/out', null],
        [2, 'InsertIntoHadoopFsRelationCommand', null, null, null],
        [3, 'AppendData', 'table', 'cat.sandbox.t', null],
      ]);
      expect(writeTargets.writes[1].raw).toContain('/sandbox/out/cut');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('produces the same normalized findings as the in-process buildEvidenceReport path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { stdout, status } = runCli([path]);
      expect(status).toBe(0);
      const cliJson = parseRun(stdout);

      const { appModel, skippedLines } = await collectRun(path);
      appModel.evidenceAvailability = deriveEvidenceAvailability(appModel, { skippedLines });
      const { json: directJson } = buildEvidenceReport(appModel, { findingsFilter: toFindingsFilter() });

      expect(cliJson.findings).toEqual(directJson.findings);
      expect(cliJson.schemaVersion).toBe(directJson.schemaVersion);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A History Server download (deflated zip, data descriptors): single-entry, and a rolling
  // log whose parts sit under eventlog_v2_<appId>/ and split mid-line.
  it('analyzes a single-entry or rolling History Server zip like the plain log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-zip-'));
    const appId = 'application_0000000000000_0001';
    const ndjson = Buffer.from(ndjsonWithSkew());
    const half = Math.floor(ndjson.length / 2);
    const zstd = (/** @type {Uint8Array} */ bytes) => new Uint8Array(zstdCompressSync(bytes));
    const logPath = join(dir, 'eventlog');
    const singlePath = join(dir, 'single.zip');
    const rollingPath = join(dir, 'rolling.zip');
    writeFileSync(logPath, ndjson);
    writeFileSync(singlePath, historyServerZip({ [`${appId}.zstd`]: zstd(ndjson) }));
    writeFileSync(rollingPath, historyServerZip({
      [`eventlog_v2_${appId}/`]: new Uint8Array(0),
      [`eventlog_v2_${appId}/appstatus_${appId}`]: new Uint8Array(0),
      [`eventlog_v2_${appId}/events_1_${appId}.zstd`]: zstd(ndjson.subarray(0, half)),
      [`eventlog_v2_${appId}/events_2_${appId}.zstd`]: zstd(ndjson.subarray(half)),
    }));
    try {
      const plain = runCli([logPath]);
      expect(plain.status).toBe(0);
      for (const path of [singlePath, rollingPath]) {
        const { stdout, stderr, status } = runCli([path]);
        expect(stderr).toBe('');
        expect(status).toBe(0);
        expect(parseEnvelope(stdout)).toEqual(parseEnvelope(plain.stdout));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 4 on a malformed (non-Spark) input file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-bad-'));
    const path = join(dir, 'garbage.txt');
    writeFileSync(path, 'this is not an event log\n');
    try {
      const { status, stderr } = runCli([path]);
      expect(status).toBe(4);
      expect(stderr).toMatch(/Not a Spark event log/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 4 on an unsupported (non-rolling) directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-dir-'));
    writeFileSync(join(dir, 'notes.txt'), 'hello');
    try {
      const { status, stderr } = runCli([dir]);
      expect(status).toBe(4);
      expect(stderr).toMatch(/rolling event-log directory/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 when a budget is violated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-budget-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--max-skew', '1.5']);
      expect(status).toBe(1);
      expect(stderr).toMatch(/\[violation\] max-skew/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 3 with a stderr warning for an inconclusive-only run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-inconclusive-'));
    const path = join(dir, 'eventlog');
    // No ApplicationEnd => untrustworthy run => efficiency is inconclusive.
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-i","App Name":"t","Timestamp":0}\n');
    try {
      const { status, stderr } = runCli([path, '--min-efficiency', '90']);
      expect(status).toBe(3);
      expect(stderr).toMatch(/\[inconclusive\] min-efficiency/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 when a run has both a violation and an inconclusive budget', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-mixed-'));
    const path = join(dir, 'eventlog');
    // No ApplicationEnd => efficiency inconclusive; the skew budget still violates.
    writeFileSync(path, ndjsonWithSkew().replace('{"Event":"SparkListenerApplicationEnd","Timestamp":2000}\n', ''));
    try {
      const { status, stderr } = runCli([path, '--max-skew', '1.5', '--min-efficiency', '90']);
      expect(status).toBe(1);
      expect(stderr).toMatch(/\[violation\] max-skew/);
      expect(stderr).toMatch(/\[inconclusive\] min-efficiency/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--format md prints the same markdown as buildEvidenceReport', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-md-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { stdout, status } = runCli([path, '--format', 'md']);
      expect(status).toBe(0);
      expect(stdout).toMatch(/^# Spark run evidence report/);

      const { appModel, skippedLines } = await collectRun(path);
      appModel.evidenceAvailability = deriveEvidenceAvailability(appModel, { skippedLines });
      const { markdown } = buildEvidenceReport(appModel, { findingsFilter: toFindingsFilter() });

      expect(stdout).toBe(`${markdown}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to JSON when --format is omitted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-default-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { stdout, status } = runCli([path]);
      expect(status).toBe(0);
      expect(() => parseEnvelope(stdout)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 on an unrecognized --format value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-badformat-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--format', 'xml']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/--format/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 3 by default (no budget flags) when the run has no ApplicationEnd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-incomplete-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-i","App Name":"t","Timestamp":0}\n');
    try {
      const { status, stderr } = runCli([path]);
      expect(status).toBe(3);
      expect(stderr).toMatch(/\[inconclusive\] run-complete/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 by default (no budget flags) when a job failed, naming the failed job', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-failedjob-'));
    const path = join(dir, 'eventlog');
    const lines = [
      { Event: 'SparkListenerApplicationStart', 'App ID': 'app-f', 'App Name': 't', Timestamp: 0 },
      { Event: 'SparkListenerJobStart', 'Job ID': 7, 'Submission Time': 10, 'Stage IDs': [], Properties: {} },
      { Event: 'SparkListenerJobEnd', 'Job ID': 7, 'Completion Time': 20, 'Job Result': { Result: 'JobFailed', Exception: { Message: 'boom' } } },
      { Event: 'SparkListenerApplicationEnd', Timestamp: 1000 },
    ];
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    try {
      const { status, stdout, stderr } = runCli([path]);
      expect(status).toBe(1);
      expect(stderr).toMatch(/\[violation\] no-failed-jobs: 1 job failed \(job id 7\)/);
      expect(parseEnvelope(stdout).budgets).toEqual([{ name: 'no-failed-jobs', status: 'violation', detail: '1 job failed (job id 7).' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 when a budget is violated with --format md', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-md-budget-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stdout, stderr } = runCli([path, '--format', 'md', '--max-skew', '1.5']);
      expect(status).toBe(1);
      expect(stderr).toMatch(/\[violation\] max-skew/);
      expect(stdout).toMatch(/^# Spark run evidence report/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes impactEstimate on findings in the default JSON output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { stdout, status } = runCli([path]);
      expect(status).toBe(0);
      const parsed = parseRun(stdout);
      const findingWithEstimate = parsed.findings.find((f) => f.impactEstimate != null);
      expect(findingWithEstimate).toBeDefined();
      expect(findingWithEstimate?.impactEstimate).toHaveProperty('basis');
      expect(findingWithEstimate?.impactEstimate).toHaveProperty('estimateMethod');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--thresholds runs the tuned detectors and labels what they changed, in JSON and Markdown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew({ dataTail: true }));
    const loose = join(dir, 'loose.json');
    writeFileSync(loose, JSON.stringify({ skew: { ratioWarn: 2 } }));
    const strict = join(dir, 'strict.json');
    writeFileSync(strict, JSON.stringify({ skew: { ratioWarn: 100 } }));
    try {
      const tuned = parseRun(runCli([path, '--thresholds', loose]).stdout);
      const skew = tuned.findings.find((f) => f.type === 'skew');
      expect(skew?.tunedThresholds).toEqual({ ratioWarn: { value: 2, default: 3 } });
      expect(tuned.summary.tunedThresholds).toEqual({ skew: { ratioWarn: { value: 2, default: 3 } } });

      const silenced = parseRun(runCli([path, '--thresholds', strict]).stdout);
      expect(silenced.findings.some((f) => f.type === 'skew')).toBe(false);
      expect(silenced.cleanChecks.find((c) => c.type === 'skew')?.tunedThresholds).toEqual({ ratioWarn: { value: 100, default: 3 } });

      const { stdout } = runCli([path, '--thresholds', loose, '--format', 'md']);
      expect(stdout).toContain('- Tuned thresholds: skew ratioWarn 2 (default 3).');
      expect(stdout).toContain('- tuned thresholds: ratioWarn 2 (default 3)');

      const untuned = parseRun(runCli([path]).stdout);
      expect(JSON.stringify(untuned)).not.toContain('tunedThresholds');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 without analyzing when the --thresholds file is missing, malformed or invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    const malformed = join(dir, 'malformed.json');
    writeFileSync(malformed, '{"skew": {');
    const invalid = join(dir, 'invalid.json');
    writeFileSync(invalid, JSON.stringify({ skew: { ratioWarm: 2 } }));
    try {
      for (const [file, message] of [
        [join(dir, 'missing.json'), 'Cannot read thresholds file'],
        [malformed, 'is not valid JSON'],
        [invalid, 'unknown threshold "skew.ratioWarm"'],
      ]) {
        const { status, stdout, stderr } = runCli([path, '--thresholds', file]);
        expect(status).toBe(2);
        expect(stdout).toBe('');
        expect(stderr).toContain(`--thresholds: `);
        expect(stderr).toContain(message);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // recommendations/cleanChecks are EvidenceReportJson keys this CLI dumps verbatim;
  // the parity test above only compares findings/schemaVersion.
  it('carries the recommendations rollup and cleanChecks list through to the CLI JSON output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { stdout, status } = runCli([path]);
      expect(status).toBe(0);
      const parsed = parseRun(stdout);
      expect(Array.isArray(parsed.recommendations)).toBe(true);
      expect(Array.isArray(parsed.cleanChecks)).toBe(true);
      expect(Array.isArray(parsed.notRunChecks)).toBe(true);
      expect(typeof parsed.summary.clean).toBe('boolean');
      expect(typeof parsed.summary.actionableFindingCount).toBe('number');
      expect(typeof parsed.verdict.title).toBe('string');
      expect(Object.keys(parsed.summary.runShape)).toEqual(['wallClockMs', 'efficiencyPct', 'unusedCoreTimePct', 'efficiencyFlag', 'unusedCoreTimeFlag', 'etlPhasesMs', 'peakBusyCores']);
      expect(parsed.verdict.steps.length).toBeGreaterThan(0);
      expect(Object.keys(parsed.summary.outcome).sort()).toEqual(['failedJobs', 'failureReason', 'failureReasonStageId', 'totalJobs']);
      expect(parsed.recommendations.length).toBeGreaterThan(0);
      expect(parsed.recommendations.every((r) => 'impactMeaning' in r && !/^Estimated/.test(r.impact ?? ''))).toBe(true);
      expect(parsed.cleanChecks.length).toBeGreaterThan(0);
      expect(parsed.findings.every((f) => typeof f.actionLabel === 'string')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when both a positional path and --shs-base-url are given', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-shs-both-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--shs-base-url', 'http://shs:18080', '--app-id', 'application_1_1']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/Pass either <event-log-file\|rolling-log-dir> or --shs-base-url, not both/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when neither a positional path nor --shs-base-url is given', () => {
    const { status, stderr } = runCli([]);
    expect(status).toBe(2);
    expect(stderr).toMatch(/Usage: sparkforensics-analyze/);
  });

  it('exits 2 when --shs-base-url is given without --app-id', () => {
    const { status, stderr } = runCli(['--shs-base-url', 'http://shs:18080']);
    expect(status).toBe(2);
    expect(stderr).toMatch(/--shs-base-url requires --app-id/);
  });

  it('exits 2 when --app-id is given without --shs-base-url', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-appid-only-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--app-id', 'application_1_1']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/--app-id\/--attempt-id require --shs-base-url/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when --attempt-id is given without --shs-base-url', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-attemptid-only-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--attempt-id', '1']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/--app-id\/--attempt-id require --shs-base-url/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when --max-regression-pct is given without --baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-noBaseline-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--max-regression-pct', '10']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/require --baseline/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when --fail-on-introduced is given without --baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-noBaseline2-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--fail-on-introduced', 'critical']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/require --baseline/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when --regression-metric is given without --baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-noBaseline3-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--regression-metric', 'executorRunTime']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/require --baseline/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 with usage on an unknown flag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-unknownflag-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjsonWithSkew());
    try {
      const { status, stderr } = runCli([path, '--max-skw', '3']);
      expect(status).toBe(2);
      expect(stderr).toMatch(/--max-skw/);
      expect(stderr).toMatch(/^Usage: sparkforensics-analyze/m);
      expect(stderr).not.toMatch(/at .*\.mjs:\d+/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 with usage when a flag is missing its value', async () => {
    // Rejected during argument parsing, before the input path is read.
    const { status, stderr } = await runMainInProcess(['eventlog', '--max-skew']);
    expect(status).toBe(2);
    expect(stderr).toMatch(/--max-skew/);
    expect(stderr).toMatch(/^Usage: sparkforensics-analyze/m);
  });

  describe('--baseline comparison mode', () => {
    // Baseline: 9 fast + 1 slow (skewed). Candidate: same shape, single-task
    // runtime longer (2000 -> 4000), a real wallClock regression.
    function ndjsonCandidate() {
      const lines = [
        '{"Event":"SparkListenerApplicationStart","App ID":"app-cand","App Name":"t","Timestamp":0}',
        '{"Event":"SparkListenerStageSubmitted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10}}',
      ];
      for (let i = 0; i < 9; i++) {
        lines.push(JSON.stringify({
          Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
          'Task Info': { 'Task ID': i, 'Launch Time': 0, 'Finish Time': 100, Failed: false, Killed: false, Speculative: false },
          'Task Metrics': { 'Executor Run Time': 100, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0 },
        }));
      }
      lines.push(JSON.stringify({
        Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
        'Task Info': { 'Task ID': 9, 'Launch Time': 0, 'Finish Time': 4000, Failed: false, Killed: false, Speculative: false },
        'Task Metrics': { 'Executor Run Time': 4000, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0 },
      }));
      lines.push('{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10,"Completion Time":4000}}');
      lines.push('{"Event":"SparkListenerApplicationEnd","Timestamp":4000}');
      return `${lines.join('\n')}\n`;
    }

    /** @param {(paths: { baselinePath: string, candidatePath: string }) => void} fn */
    function withBaselineAndCandidate(fn) {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-baseline-'));
      const baselinePath = join(dir, 'baseline');
      const candidatePath = join(dir, 'candidate');
      writeFileSync(baselinePath, ndjsonWithSkew());
      writeFileSync(candidatePath, ndjsonCandidate());
      try {
        return fn({ baselinePath, candidatePath });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('puts the run and its comparison in the envelope, validated against the schema', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { stdout, status } = runCli([candidatePath, '--baseline', baselinePath]);
        expect(status).toBe(0);
        const parsed = parseEnvelope(stdout);
        expect(Object.keys(parsed)).toEqual(['schemaVersion', 'run', 'comparison', 'budgets']);
        expect(parsed.schemaVersion).toBe(1);
        expect(parsed.budgets).toEqual([{ name: 'no-failed-jobs', status: 'pass', detail: 'No job failed.' }]);
        expect(Array.isArray(parsed.run.findings)).toBe(true);
        expect(parsed.comparison).toMatchObject({ confidence: expect.any(String) });
        expect(parsed.comparison?.verdict).toMatchObject({ title: expect.any(String), tone: expect.any(String) });
        expect(Array.isArray(parsed.comparison?.verdict.sentences)).toBe(true);
        expect(Array.isArray(parsed.comparison?.metrics)).toBe(true);
        expect(parsed.comparison?.findings).toHaveProperty('introduced');
        expect(parsed.comparison?.findings).toHaveProperty('resolved');
        expect(parsed.comparison).not.toHaveProperty('baselineLabel');
        expect(parsed.comparison).not.toHaveProperty('candidateLabel');
        expect(parsed.comparison).not.toHaveProperty('stageSkew');
        expect(parsed.comparison).not.toHaveProperty('baseStages');
        expect(parsed.comparison).not.toHaveProperty('candStages');
      });
    });

    it('appends a Comparison to baseline section to the markdown output', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { stdout, status } = runCli([candidatePath, '--baseline', baselinePath, '--format', 'md']);
        expect(status).toBe(0);
        expect(stdout).toMatch(/^# Spark run evidence report/);
        // The CLI's labels are the role names, so the verdict follows the heading directly.
        expect(stdout).toMatch(/## Comparison to baseline\n\n(?!Baseline:)\S/);
      });
    });

    it('omits the comparison from the envelope when --baseline is omitted', () => {
      withBaselineAndCandidate(({ candidatePath }) => {
        const { stdout, status } = runCli([candidatePath]);
        expect(status).toBe(0);
        const parsed = parseEnvelope(stdout);
        expect(Object.keys(parsed)).toEqual(['schemaVersion', 'run', 'budgets']);
        expect(parsed.schemaVersion).toBe(1);
        expect(parsed.comparison).toBeUndefined();
        expect(parsed.budgets).toEqual([{ name: 'no-failed-jobs', status: 'pass', detail: 'No job failed.' }]);
        expect(Array.isArray(parsed.run.findings)).toBe(true);
      });
    });

    it('exits 1 with a max-regression violation when the candidate regressed beyond budget', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([candidatePath, '--baseline', baselinePath, '--max-regression-pct', '10']);
        expect(status).toBe(1);
        expect(stderr).toMatch(/\[violation\] max-regression/);
      });
    });

    it('passes max-regression when the regression is within budget', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([candidatePath, '--baseline', baselinePath, '--max-regression-pct', '150']);
        expect(status).toBe(0);
        expect(stderr).not.toMatch(/\[violation\] max-regression/);
      });
    });

    it('respects --regression-metric to check a non-default metric key', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([
          candidatePath, '--baseline', baselinePath,
          '--max-regression-pct', '1', '--regression-metric', 'executorRunTime',
        ]);
        expect(status).toBe(1);
        expect(stderr).toMatch(/\[violation\] max-regression/);
      });
    });

    it('exits 2 with usage when checking a metric key that is not a known comparison metric', async () => {
      // Rejected during flag validation, before either run is read.
      const { status, stderr } = await runMainInProcess([
        'candidate', '--baseline', 'baseline',
        '--max-regression-pct', '1', '--regression-metric', 'notARealMetric',
      ]);
      expect(status).toBe(2);
      expect(stderr).toMatch(/Unknown --regression-metric "notARealMetric"/);
      expect(stderr).toMatch(/^Usage: sparkforensics-analyze/m);
    });

    it('exits 2 when --regression-metric is given with --baseline but without --max-regression-pct', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([
          candidatePath, '--baseline', baselinePath, '--regression-metric', 'executorRunTime',
        ]);
        expect(status).toBe(2);
        expect(stderr).toMatch(/--regression-metric requires --max-regression-pct/);
      });
    });

    it('exits 0 with --fail-on-introduced when no finding band was introduced', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([candidatePath, '--baseline', baselinePath, '--fail-on-introduced', 'critical']);
        expect(status).toBe(0);
        expect(stderr).not.toMatch(/\[violation\] fail-on-introduced/);
      });
    });

    it('exits 2 for --max-regression-pct with an empty value', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([candidatePath, '--baseline', baselinePath, '--max-regression-pct=']);
        expect(status).toBe(2);
        expect(stderr).toMatch(/--max-regression-pct needs a non-negative decimal number/);
      });
    });

    it('exits 2 when --fail-on-introduced is given an unrecognized impact band', () => {
      withBaselineAndCandidate(({ baselinePath, candidatePath }) => {
        const { status, stderr } = runCli([candidatePath, '--baseline', baselinePath, '--fail-on-introduced', 'criticall']);
        expect(status).toBe(2);
        expect(stderr).toMatch(/--fail-on-introduced: unknown value "criticall" \(expected one of: all, critical, warning, info\)/);
      });
    });
  });

  describe('flag value validation', () => {
    // Each row is a value the old bare Number() or an unchecked filter let through as a pass.
    const BAD_FLAG_VALUES = [
      ['--min-efficiency', '', /--min-efficiency needs a non-negative decimal number/],
      ['--min-efficiency', '-5', /--min-efficiency needs a non-negative decimal number/],
      ['--max-runtime', ' ', /--max-runtime needs a non-negative decimal number/],
      ['--max-spill', '0x10', /--max-spill needs a non-negative decimal number/],
      ['--max-skew', '1e3', /--max-skew needs a non-negative decimal number/],
      ['--max-failed-task-rate', 'abc', /--max-failed-task-rate needs a non-negative decimal number/],
      ['--stage', '', /--stage needs a non-negative integer stage id/],
      ['--stage', '0x2', /--stage needs a non-negative integer stage id/],
      ['--stage', '-1', /--stage needs a non-negative integer stage id/],
      ['--impact', 'bogus', /--impact: unknown impact band "bogus" \(expected a list from: critical, warning, info\)/],
      ['--impact', 'critical,bogus', /--impact: unknown impact band "bogus"/],
      ['--impact', '', /--impact: no impact band given/],
      ['--type', 'nonsense', /--type: unknown finding type "nonsense" \(expected a list from: /],
      ['--type', '', /--type: no finding type given/],
      ['--intent', 'speed', /--intent: unknown value "speed" \(expected one of: cost, performance\)/],
    ];

    it.each(BAD_FLAG_VALUES)('exits 2 for %s "%s"', (flag, value, message) => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-flagval-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        // The = form keeps a leading-dash value attached to its flag.
        const { status, stderr, stdout } = runCli([path, `${flag}=${value}`]);
        expect(status).toBe(2);
        expect(stderr).toMatch(message);
        expect(stdout).toBe('');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('still accepts plain non-negative decimals and every known band and type', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-flagval-ok-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        // Exit 3 (an inconclusive budget on this small log) is fine: the point is no usage error.
        const { status, stderr } = runCli([
          path, '--max-runtime', '60000', '--max-spill', '0', '--max-skew', '50.5', '--max-failed-task-rate', '5',
          '--min-efficiency', '0', '--impact', 'critical,warning,info', '--type', 'straggler,skew', '--stage', '1',
        ]);
        expect(status).not.toBe(2);
        expect(stderr).not.toMatch(/needs a non-negative|unknown (impact band|finding type)/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('--redact', () => {
    // App Name is free text the redactor's host/IP scan reaches; an
    // ip-10-20-30-40-shaped name exercises host pseudonymization without a
    // full slowHost fixture.
    /** @param {string} appId */
    function ndjsonWithHostName(appId) {
      const lines = [
        `{"Event":"SparkListenerApplicationStart","App ID":"${appId}","App Name":"ip-10-20-30-40","Timestamp":0}`,
        '{"Event":"SparkListenerApplicationEnd","Timestamp":100}',
      ];
      return `${lines.join('\n')}\n`;
    }

    it('pseudonymizes the app id and host tokens in single-run JSON output', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-redact-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithHostName('app-redact-test'));
      try {
        const plain = parseRun(runCli([path]).stdout);
        expect(plain.summary.app.id).toBe('app-redact-test');
        expect(plain.summary.app.name).toBe('ip-10-20-30-40');

        const redacted = parseRun(runCli([path, '--redact']).stdout);
        expect(redacted.summary.app.id).toBe('app-1');
        // The app name takes the app id's pseudonym, as list_runs does.
        expect(redacted.summary.app.name).toBe('app-1');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('pseudonymizes the candidate report in --baseline comparison mode too', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-redact-baseline-'));
      const baselinePath = join(dir, 'baseline');
      const candidatePath = join(dir, 'candidate');
      writeFileSync(baselinePath, ndjsonWithSkew());
      writeFileSync(candidatePath, ndjsonWithHostName('app-redact-cand'));
      try {
        const { stdout, status } = runCli([candidatePath, '--baseline', baselinePath, '--redact']);
        expect(status).toBe(0);
        const { run } = parseEnvelope(stdout);
        expect(run.summary.app.id).toBe('app-1');
        expect(run.summary.app.name).toBe('app-1');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('--impact/--type/--stage findings filter', () => {
    // ndjsonWithSkew() produces exactly 3 findings: memoryUtilization (info,
    // no stage), plus skew and straggler (both critical, stage 1: its one
    // 2000ms task gates the whole 2000ms stage).
    it('narrows findings by --type, leaving recommendations/cleanChecks/summary full', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const full = parseRun(runCli([path]).stdout);
        const { stdout, status } = runCli([path, '--type', 'straggler']);
        expect(status).toBe(0);
        const filtered = parseRun(stdout);
        expect(filtered.findings).toHaveLength(1);
        expect(filtered.findings[0].type).toBe('straggler');
        expect(filtered.recommendations).toEqual(full.recommendations);
        expect(filtered.cleanChecks).toEqual(full.cleanChecks);
        expect(filtered.summary.findingCount).toBe(full.summary.findingCount);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('orders by --intent, names it and notes each finding, and leaves the report alone without it', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-intent-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const plain = parseRun(runCli([path, '--impact', 'critical,warning,info']).stdout);
        expect(plain).not.toHaveProperty('intent');
        expect(plain.findings.every((f) => !('intentNote' in f))).toBe(true);
        expect(plain.findings.map((f) => f.type)).toEqual(['straggler', 'memoryUtilization', 'stageShape']);
        const { stdout, status } = runCli([path, '--impact', 'critical,warning,info', '--intent', 'cost']);
        expect(status).toBe(0);
        const run = parseRun(stdout);
        expect(run.intent).toBe('cost');
        // The slow task holds a core 1,900 ms past the 100 ms its peers take; stageShape idles none; memoryUtilization has no core-time figure.
        expect(run.findings.map((f) => [f.type, f.intentNote?.savings?.value ?? null])).toEqual([
          ['straggler', 1900], ['stageShape', 0], ['memoryUtilization', null],
        ]);
        expect(run.findings.every((f) => Array.isArray(f.intentNote?.guards))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('narrows findings by --stage', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const { stdout, status } = runCli([path, '--stage', '1', '--impact', 'critical,warning,info']);
        expect(status).toBe(0);
        const { findings } = parseRun(stdout);
        // The one 2000ms task gates the whole 2000ms stage, so stageShape's taskStageSkew fires too.
        // The tail has no measured cause, so it is straggler's alone.
        expect(findings.map((f) => f.type).sort()).toEqual(['stageShape', 'straggler']);
        expect(findings.every((f) => f.stageId === 1)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('leaves info findings out unless --impact names them, and counts them in notesHidden', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const byDefault = parseRun(runCli([path]).stdout);
        const all = parseRun(runCli([path, '--impact', 'critical,warning,info']).stdout);
        const infoCount = all.findings.filter((f) => f.impactBand === 'info').length;
        expect(infoCount).toBeGreaterThan(0);
        expect(byDefault.findings.some((f) => f.impactBand === 'info')).toBe(false);
        expect(byDefault.notesHidden).toBe(infoCount);
        expect(all.notesHidden).toBe(0);
        expect(byDefault.summary.impactBandCounts).toEqual(all.summary.impactBandCounts);
        const md = runCli([path, '--format', 'md']).stdout;
        expect(md).toContain(`- Notes hidden: ${infoCount} info finding`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('narrows findings by --impact, allowing it to filter out every finding', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const { stdout, status } = runCli([path, '--impact', 'warning']);
        expect(status).toBe(0);
        const { findings } = parseRun(stdout);
        expect(findings).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('accepts a comma-separated --impact/--type list and combines dimensions as AND', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const { stdout, status } = runCli([path, '--impact', 'info,critical', '--type', 'straggler', '--stage', '1']);
        expect(status).toBe(0);
        const { findings } = parseRun(stdout);
        expect(findings).toHaveLength(1);
        expect(findings[0].type).toBe('straggler');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('exits 2 on a non-integer --stage value', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, ndjsonWithSkew());
      try {
        const { status, stderr } = runCli([path, '--stage', 'not-a-number']);
        expect(status).toBe(2);
        expect(stderr).toMatch(/--stage needs a non-negative integer stage id/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('filters only the candidate\'s findings in --baseline comparison mode', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-filter-baseline-'));
      const baselinePath = join(dir, 'baseline');
      const candidatePath = join(dir, 'candidate');
      writeFileSync(baselinePath, ndjsonWithSkew());
      writeFileSync(candidatePath, ndjsonWithSkew());
      try {
        const full = parseEnvelope(runCli([candidatePath, '--baseline', baselinePath]).stdout);
        const { stdout, status } = runCli([candidatePath, '--baseline', baselinePath, '--type', 'straggler']);
        expect(status).toBe(0);
        const { run } = parseEnvelope(stdout);
        expect(run.findings.every((f) => f.type === 'straggler')).toBe(true);
        expect(run.findings.length).toBeGreaterThan(0);
        expect(run.recommendations).toEqual(full.run.recommendations);
        expect(run.cleanChecks).toEqual(full.run.cleanChecks);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('produces the same normalized findings as the file-based path for an equivalent SHS run', async () => {
    const ndjson = ndjsonWithSkew();

    const { stdout, status } = await runMainInProcess(
      ['--shs-base-url', 'http://shs:18080', '--app-id', 'application_1_1'],
      { fetchImpl: shsZipFetch(ndjson) },
    );
    expect(status).toBe(0);
    const cliJson = parseRun(stdout);

    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-shs-parity-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, ndjson);
    try {
      const { appModel, skippedLines } = await collectRun(path);
      appModel.evidenceAvailability = deriveEvidenceAvailability(appModel, { skippedLines });
      const { json: directJson } = buildEvidenceReport(appModel, { findingsFilter: toFindingsFilter() });

      expect(cliJson.findings).toEqual(directJson.findings);
      expect(cliJson.schemaVersion).toBe(directJson.schemaVersion);
      expect(Array.isArray(cliJson.recommendations)).toBe(true);
      expect(Array.isArray(cliJson.cleanChecks)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sparkforensics-analyze --out', () => {
  /** @type {string} */
  let dir;
  /** @type {string} */
  let logPath;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sparkforensics-out-'));
    logPath = join(dir, 'eventlog');
    writeFileSync(logPath, ndjsonWithSkew());
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('exits 2 before analyzing when the parent folder of --out does not exist', async () => {
    const target = join(dir, 'missing', 'report.json');
    const { status, stderr, stdout } = await runMainInProcess([logPath, '--out', target]);
    expect(status).toBe(2);
    expect(stderr).toContain(`--out: ${join(dir, 'missing')} does not exist (ENOENT)`);
    expect(stderr).not.toContain('Internal error');
    expect(stderr).not.toContain('at writeFileSync');
    expect(stdout).toBe('');
  });

  it('exits 2 when --out is an existing folder', async () => {
    const { status, stderr } = await runMainInProcess([logPath, '--out', dir]);
    expect(status).toBe(2);
    expect(stderr).toContain(`--out: ${dir} is a directory`);
  });

  it('exits 2 when the parent of --out is a file', async () => {
    const { status, stderr } = await runMainInProcess([logPath, '--out', join(logPath, 'report.json')]);
    expect(status).toBe(2);
    expect(stderr).toContain('is not a directory');
  });

  it('exits 2 without claiming the folder is missing when a component of the --out parent is a file', async () => {
    const { status, stderr } = await runMainInProcess([logPath, '--out', join(logPath, 'sub', 'report.json')]);
    expect(status).toBe(2);
    expect(stderr).toContain(`--out: ${join(logPath, 'sub')} cannot be read (ENOTDIR)`);
    expect(stderr).not.toContain('does not exist');
  });

  it('writes the report to a writable --out', async () => {
    const target = join(dir, 'report.json');
    const { status } = await runMainInProcess([logPath, '--out', target]);
    expect(status).toBe(0);
    expect(JSON.parse(readFileSync(target, 'utf8')).run).toHaveProperty('generator');
  });

  it('prints only the message, with no stack trace, when the write itself fails with ENOENT', async () => {
    // A dangling symlink passes the up-front check (its parent folder exists) and fails on write.
    const link = join(dir, 'dangling.json');
    symlinkSync(join(dir, 'gone', 'report.json'), link);
    const { status, stderr } = await runMainInProcess([logPath, '--out', link]);
    expect(status).toBe(6);
    expect(stderr).toMatch(/^ENOENT: no such file or directory/);
    expect(stderr).not.toContain('Internal error');
    expect(stderr).not.toContain('    at ');
    expect(existsSync(join(dir, 'gone'))).toBe(false);
  });
});

describe('sparkforensics-analyze metrics and effectiveConf blocks', () => {
  function ndjsonWithConf() {
    const props = {
      'spark.executor.memory': '4g',
      'spark.executor.cores': '2',
      'spark.sql.shuffle.partitions': '64',
      'spark.hadoop.fs.s3a.secret.key': 'top-secret-value',
      'spark.jdbc.url': 'jdbc:sqlserver://db:1433;user=u;password=hunter2;encrypt=true',
      'spark.storage.url': 'https://acct.blob.core.windows.net/c?sv=1&sig=SASSIGNATURE',
    };
    const lines = ndjsonWithSkew().trimEnd().split('\n');
    lines.splice(1, 0, JSON.stringify({ Event: 'SparkListenerEnvironmentUpdate', 'Spark Properties': props }));
    lines.splice(2, 0, JSON.stringify({ Event: 'SparkListenerExecutorAdded', Timestamp: 0, 'Executor ID': '1', 'Executor Info': { Host: 'h1', 'Total Cores': 2 } }));
    return `${lines.join('\n')}\n`;
  }

  /** @param {string} content @param {(path: string) => void} fn */
  function withLog(content, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-metrics-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, content);
    try { return fn(path); } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('adds a versioned metrics block beside the unchanged evidence report', () => {
    withLog(ndjsonWithConf(), (path) => {
      const out = parseRun(runCli([path]).stdout);
      expect(out.metrics.schemaVersion).toBe(1);
      expect(out.metrics.runComplete).toBe(true);
      expect(out.metrics.shape).toMatchObject({ taskCount: 10, stageCount: 1 });
      expect(out.metrics.time.executorRunTimeMs).toBe(2900);
      // One executor, 2 cores, alive from 0 to the 2 s application end.
      expect(out.metrics.allocation.coreHours).toBeCloseTo((2 * 2) / 3600, 10);
      expect(out.metrics.allocation).toMatchObject({ executorsPeak: 1, executorCores: 2, executorSeconds: 2, dynamicAllocation: null });
      expect(out.metrics.python.shareOfTaskRunTime).toBe(0);
      expect(Object.keys(out.metrics.stages)).toHaveLength(1);
      expect(out.schemaVersion).toBeGreaterThan(0); // evidence report's own version, untouched
    });
  });

  it('stamps the report with the CLI package name, version and core build id', () => {
    withLog(ndjsonWithConf(), (path) => {
      const { name, version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
      const { generator } = parseRun(runCli([path]).stdout);
      expect(generator).toEqual({ name, version, buildId: expect.any(String) });
      expect(generator?.buildId).not.toBe('');
      // The stamp holds no run identifiers, so redaction leaves it as is.
      expect(parseRun(runCli([path, '--redact']).stdout).generator).toEqual(generator);
    });
  });

  it('names the application beside the generator', () => {
    withLog(ndjsonWithConf(), (path) => {
      const { app } = parseRun(runCli([path]).stdout);
      expect(Object.keys(app)).toEqual(['id', 'attemptId']);
      expect(app.attemptId).toBeNull();
    });
  });

  it('reports null for what a log without CPU time cannot provide', () => {
    withLog(ndjsonWithSkew(), (path) => {
      const { metrics } = parseRun(runCli([path]).stdout);
      expect(metrics.time.executorCpuTimeMs).toBeNull();
      expect(metrics.allocation).toEqual({
        coreHours: null, memoryGbHours: null, dynamicAllocation: null,
        executorsPeak: null, executorsMean: null, executorCores: null, executorSeconds: null,
      });
    });
  });

  it('lists the effective conf, withholding secret values and URL credentials', () => {
    withLog(ndjsonWithConf(), (path) => {
      const { stdout } = runCli([path]);
      const { effectiveConf } = parseRun(stdout);
      expect(effectiveConf?.values['spark.sql.shuffle.partitions']).toBe('64');
      // The default secret pattern matches the JDBC URL's value ("password"), as in Spark.
      expect(effectiveConf?.maskedKeys).toEqual(['spark.hadoop.fs.s3a.secret.key', 'spark.jdbc.url']);
      expect(effectiveConf?.values['spark.storage.url']).toContain('sig=[redacted]');
      for (const leaked of ['top-secret-value', 'hunter2', 'SASSIGNATURE']) expect(stdout).not.toContain(leaked);
    });
  });

  it('narrows the conf with --conf-keys and adds a --conf-redact-regex pattern', () => {
    withLog(ndjsonWithConf(), (path) => {
      const narrowed = parseRun(runCli([path, '--conf-keys', 'spark.executor.memory,spark.nope']).stdout).effectiveConf;
      expect(narrowed?.values).toEqual({ 'spark.executor.memory': '4g' });
      expect(narrowed?.absentKeys).toEqual(['spark.nope']);
      const extra = parseRun(runCli([path, '--conf-redact-regex', 'shuffle']).stdout).effectiveConf;
      expect(extra?.maskedKeys).toContain('spark.sql.shuffle.partitions');
    });
  });

  it('exits 2 on an invalid --conf-redact-regex or an empty --conf-keys', async () => {
    // Both are rejected before the log is read, so a path that does not exist is enough.
    const badRegex = await runMainInProcess(['missing-eventlog', '--conf-redact-regex', '(']);
    expect(badRegex.status).toBe(2);
    expect(badRegex.stderr).toContain('--conf-redact-regex:');
    expect(badRegex.stdout).toBe('');
    const emptyKeys = await runMainInProcess(['missing-eventlog', '--conf-keys', ',']);
    expect(emptyKeys.status).toBe(2);
    expect(emptyKeys.stderr).toContain('--conf-keys needs at least one property name.');
    expect(emptyKeys.stdout).toBe('');
  });

  it('exits 2 on an unknown --config-patch platform', async () => {
    const result = await runMainInProcess(['missing-eventlog', '--config-patch', 'databricks']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--config-patch: unknown platform "databricks"');
    expect(result.stdout).toBe('');
  });

  describe.skipIf(!corpusLog('external/external-app-20161115172038-0000.ndjson'))('--config-patch on a public corpus log', () => {
    const log = /** @type {string} */ (corpusLog('external/external-app-20161115172038-0000.ndjson'));

    it('lists the properties without a flag and renders none', () => {
      const { configPatch } = parseRun(runCli([log]).stdout);
      expect(configPatch.properties.length).toBeGreaterThan(0);
      expect(configPatch.rendered).toBeUndefined();
    });

    it('adds the rendered patch for the named platform', () => {
      const { configPatch } = parseRun(runCli([log, '--config-patch', 'emr-serverless']).stdout);
      expect(configPatch.rendered?.platform).toBe('emr-serverless');
      const [{ classification, properties }] = JSON.parse(configPatch.rendered?.text ?? '{}').applicationConfiguration;
      expect(classification).toBe('spark-defaults');
      expect(Object.keys(properties)).toEqual(configPatch.properties.map((/** @type {{ key: string }} */ p) => p.key));
    });

    it('adds a Config patch section to the Markdown report', () => {
      const { stdout } = runCli([log, '--config-patch', 'spark-submit', '--format', 'md']);
      expect(stdout).toContain('## Config patch (spark-submit)');
      expect(stdout).toContain('--conf spark.');
    });
  });

  it('puts both blocks under run in --baseline mode and accepts the new regression metrics', () => {
    withLog(ndjsonWithConf(), (path) => {
      const { stdout, status } = runCli([path, '--baseline', path, '--max-regression-pct', '10', '--regression-metric', 'allocatedCoreHours']);
      expect(status).toBe(0);
      const parsed = parseEnvelope(stdout);
      expect(parsed.run.metrics.schemaVersion).toBe(1);
      expect(parsed.run.effectiveConf?.schemaVersion).toBe(1);
      const keys = parsed.comparison?.metrics.map((m) => m.key);
      expect(keys).toContain('executorCpuTime');
      expect(keys).toContain('allocatedCoreHours');
      expect(runCli([path, '--baseline', path, '--max-regression-pct', '10', '--regression-metric', 'executorCpuTime']).status).not.toBe(2);
    });
  });

  it('pseudonymizes a conf host name wherever it appears under --redact', () => {
    const base = ndjsonWithConf().trimEnd().split('\n');
    base[1] = JSON.stringify({ Event: 'SparkListenerEnvironmentUpdate', 'Spark Properties': {
      'spark.driver.host': 'node-7.internal', 'spark.driver.appUIAddress': 'http://node-7.internal:4040',
      'spark.app.name': 'customer-job', 'spark.a': '1',
    } });
    withLog(`${base.join('\n')}\n`, (path) => {
      const { stdout } = runCli([path, '--redact']);
      expect(stdout).not.toContain('node-7.internal');
      expect(stdout).not.toContain('customer-job');
      const values = parseRun(stdout).effectiveConf?.values ?? {};
      expect(values['spark.driver.host']).toMatch(/^host-\d+$/);
      expect(values['spark.driver.appUIAddress']).toBe(`http://${values['spark.driver.host']}:4040`);
      expect(values['spark.a']).toBe('1');
    });
  });
});

describe('skipped log lines', () => {
  // The skew fixture is a complete log; corrupting 6 of its TaskEnd lines leaves it complete but short of records.
  /** @param {boolean} damage @param {(path: string) => void} fn */
  function withDamagedLog(damage, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-skipped-'));
    const path = join(dir, 'eventlog');
    let replaced = 0;
    const lines = ndjsonWithSkew().split('\n').filter(Boolean);
    writeFileSync(path, `${lines.map((l) => (damage && l.includes('SparkListenerTaskEnd') && replaced++ < 6 ? '{corrupt' : l)).join('\n')}\n`);
    try { return fn(path); } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('shows the count in the JSON report and gates inconclusive (exit 3) for a damaged log', () => {
    withDamagedLog(true, (path) => {
      const { stdout, stderr, status } = runCli([path]);
      expect(parseRun(stdout).summary.skippedLines).toBe(6);
      expect(stderr).toMatch(/\[inconclusive\] parse-incomplete/);
      expect(status).toBe(3);
    });
  });

  it('shows the count in the Markdown report', () => {
    withDamagedLog(true, (path) => {
      expect(runCli([path, '--format', 'md']).stdout).toContain('- Skipped lines: 6');
    });
  });

  it('reports zero skipped lines and does not change the exit code for a clean log', () => {
    withDamagedLog(false, (path) => {
      const { stdout, stderr, status } = runCli([path]);
      expect(parseRun(stdout).summary.skippedLines).toBe(0);
      expect(stderr).not.toMatch(/parse-incomplete/);
      expect(status).toBe(0);
    });
  });

  it('shows a damaged baseline\'s count in the comparison and gates inconclusive', () => {
    withDamagedLog(false, (clean) => withDamagedLog(true, (damagedBaseline) => {
      const { stdout, stderr, status } = runCli([clean, '--baseline', damagedBaseline]);
      const payload = parseEnvelope(stdout);
      expect(payload.run.summary.skippedLines).toBe(0);
      expect(payload.comparison?.baselineSkippedLines).toBe(6);
      expect(stderr).toMatch(/\[inconclusive\] parse-incomplete: .*baseline 6 lines/);
      expect(status).toBe(3);
      expect(runCli([clean, '--baseline', damagedBaseline, '--format', 'md']).stdout).toContain('- Baseline skipped lines: 6');
    }));
  });

  it('reports zero baseline skipped lines for a clean baseline', () => {
    withDamagedLog(false, (clean) => {
      const { stdout, status } = runCli([clean, '--baseline', clean]);
      expect(parseEnvelope(stdout).comparison?.baselineSkippedLines).toBe(0);
      expect(status).toBe(0);
    });
  });
});

describe('sparkforensics-analyze JSON envelope', () => {
  // A baseline, a candidate and a file that is not an event log, to cover pass and error lines.
  /** @param {(paths: { baseline: string, candidate: string, other: string, garbage: string }) => void} fn */
  function withLogs(fn) {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-e2e-envelope-'));
    const paths = { baseline: join(dir, 'baseline'), candidate: join(dir, 'candidate'), other: join(dir, 'other'), garbage: join(dir, 'garbage') };
    writeFileSync(paths.baseline, ndjsonWithSkew());
    writeFileSync(paths.candidate, ndjsonWithSkew());
    writeFileSync(paths.other, ndjsonWithSkew({ dataTail: true }));
    writeFileSync(paths.garbage, 'this is not an event log\n');
    try {
      return fn(paths);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes schemaVersion, run and budgets for a single run, and nothing else', () => {
    withLogs(({ candidate }) => {
      const { stdout, status } = runCli([candidate]);
      expect(status).toBe(0);
      const envelope = parseEnvelope(stdout);
      expect(Object.keys(envelope)).toEqual(['schemaVersion', 'run', 'budgets']);
      expect(envelope.schemaVersion).toBe(1);
      expect(envelope.budgets).toEqual([{ name: 'no-failed-jobs', status: 'pass', detail: 'No job failed.' }]);
      expect(envelope.run.schemaVersion).toEqual(expect.any(Number));
    });
  });

  it('writes the same envelope keys with --baseline, with the comparison beside the run', () => {
    withLogs(({ candidate, baseline }) => {
      const { stdout, status } = runCli([candidate, '--baseline', baseline]);
      expect(status).toBe(0);
      expect(Object.keys(parseEnvelope(stdout))).toEqual(['schemaVersion', 'run', 'comparison', 'budgets']);
    });
  });

  it.each([[[]], [['--redact']]])('matches the schema in a single run, with --baseline and in NDJSON (%j)', (extra) => {
    withLogs(({ candidate, baseline, other }) => {
      parseEnvelope(runCli([candidate, ...extra]).stdout);
      parseEnvelope(runCli([candidate, '--baseline', baseline, ...extra]).stdout);
      const lines = parseNdjsonLines(runCli([candidate, other, '--baseline', baseline, ...extra]).stdout);
      expect(lines).toHaveLength(2);
    });
  });

  it('writes an error line with null run and comparison among the lines for several candidates', () => {
    withLogs(({ candidate, garbage, other, baseline }) => {
      const { stdout, status } = runCli([candidate, garbage, other, '--baseline', baseline]);
      const lines = parseNdjsonLines(stdout);
      expect(lines.map((l) => l.status)).toEqual(['pass', 'error', 'pass']);
      expect(lines.every((l) => l.schemaVersion === 1)).toBe(true);
      expect(lines[1]).toMatchObject({ exitCode: 4, run: null, comparison: null, budgets: [] });
      expect(lines[0].run?.findings).toBeDefined();
      expect(status).toBe(4);
    });
  });

  it('lists every budget result, passes included, in the JSON and keeps the summary on stderr', () => {
    withLogs(({ candidate }) => {
      const { stdout, stderr, status } = runCli([candidate, '--max-runtime', '100000', '--max-skew', '1.5']);
      expect(status).toBe(1);
      const { budgets } = parseEnvelope(stdout);
      expect(budgets.map((b) => [b.name, b.status])).toEqual([['max-runtime', 'pass'], ['max-skew', 'violation'], ['no-failed-jobs', 'pass']]);
      // The human summary on stderr names the violation only; the JSON lists every result.
      expect(stderr).toMatch(/\[violation\] max-skew/);
      expect(stderr).not.toMatch(/max-runtime/);
    });
  });

  it('exits 1 for a failing budget and carries the failing result in budgets', () => {
    withLogs(({ candidate }) => {
      const { stdout, stderr, status } = runCli([candidate, '--max-skew', '1.5']);
      expect(status).toBe(1);
      expect(stderr).toMatch(/\[violation\] max-skew/);
      const { budgets } = parseEnvelope(stdout);
      expect(budgets).toContainEqual(expect.objectContaining({ name: 'max-skew', status: 'violation', detail: expect.any(String) }));
    });
  });

  it('rejects --legacy-json as a usage error', () => {
    withLogs(({ candidate }) => {
      const { stdout, status } = runCli([candidate, '--legacy-json']);
      expect(status).toBe(2);
      expect(stdout).toBe('');
    });
  });
});

describe('sparkforensics-analyze with a log path', () => {
  it('makes no network call', () => {
    const guard = denyNetwork();
    try {
      const log = join(process.cwd(), '..', 'core', 'test', 'fixtures', 'synthetic', 'stage-slowness.ndjson');
      const { stdout, status } = spawnSync(binPath, [log], { encoding: 'utf8', env: { ...process.env, ...guard.env } });
      expect(status).toBe(0);
      expect(JSON.parse(stdout).run.summary.app.id).toBe('application_0000000000000_0001');
      expect(guard.attempts()).toEqual([]);
    } finally {
      guard.cleanup();
    }
  });
});
