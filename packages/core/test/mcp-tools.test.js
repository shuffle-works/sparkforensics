import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveOrCreateRun, diagnoseRun, getFindingEvidence, getFindingDocumentation, getReferenceDoc, getRunSummary, compareRuns, evaluateBudgetsForRun,
} from '../src/mcp-tools.js';
import * as collectRunModule from '../src/cli/collect-run.js';
import { buildEvidenceReport } from '../src/evidence-report.js';
import { parseThresholdOverrides } from '../src/threshold-overrides.ts';
import { evaluateBudgets } from '../src/cli/budgets.js';
import { buildComparisonOutput } from '../src/comparison-output.js';
import { COMPARISON_METRIC_KEYS } from '../src/run-comparison.js';
import { analyzedRunFrom } from './fixtures/analyzed-run.js';
// Helper lives at repo-root tests/helpers/: shared with tests/cli-sparkforensics-analyze.test.js.
import { shsZipFetch } from '../../../tests/helpers/shs-fixtures.js';
import { present } from './fixtures/present.js';

/** @typedef {import('../src/mcp-tools.ts').DiagnoseRunResult['findings'][number]} FindingRowOfEither */

/** The full-view row, which carries the impact estimate the compact row drops. @param {FindingRowOfEither | undefined} row */
function fullRowOf(row) {
  if (!row || !('impactEstimate' in row)) throw new Error('expected a full finding row');
  return row;
}

function tmpEventLog() {
  const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
  const path = join(dir, 'eventlog');
  writeFileSync(path,
    '{"Event":"SparkListenerApplicationStart","App ID":"app-1","App Name":"t","Timestamp":0}\n'
    + '{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n');
  return { dir, path };
}

// Produces exactly 2 findings (memoryUtilization info/no-stage, straggler info/stage 1): one slow task among 9 fast ones.
function tmpEventLogWithFindings() {
  const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
  const path = join(dir, 'eventlog');
  const lines = [
    '{"Event":"SparkListenerApplicationStart","App ID":"app-findings","App Name":"t","Timestamp":0}',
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
    'Task Info': { 'Task ID': 9, 'Launch Time': 0, 'Finish Time': 2000, Failed: false, Killed: false, Speculative: false },
    'Task Metrics': { 'Executor Run Time': 2000, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0 },
  }));
  lines.push('{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10,"Completion Time":2000}}');
  lines.push('{"Event":"SparkListenerApplicationEnd","Timestamp":2000}');
  writeFileSync(path, `${lines.join('\n')}\n`);
  return { dir, path };
}

describe('resolveOrCreateRun (path source)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('parses a path source and mints a runId', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId, appModel } = await resolveOrCreateRun({ source: { path } });
      expect(typeof runId).toBe('string');
      expect(present(appModel.app).id).toBe('app-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses the cached runId on a second call with the same path (no re-parse)', async () => {
    const { dir, path } = tmpEventLog();
    const spy = vi.spyOn(collectRunModule, 'collectRun');
    try {
      const first = await resolveOrCreateRun({ source: { path } });
      const second = await resolveOrCreateRun({ source: { path } });
      expect(second.runId).toBe(first.runId);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dedupes concurrent resolutions for the same uncached source (no duplicate parse)', async () => {
    const { dir, path } = tmpEventLog();
    const spy = vi.spyOn(collectRunModule, 'collectRun');
    try {
      const [first, second] = await Promise.all([
        resolveOrCreateRun({ source: { path } }),
        resolveOrCreateRun({ source: { path } }),
      ]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(second.runId).toBe(first.runId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks up an existing runId directly, bypassing source resolution', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const byId = await resolveOrCreateRun({ runId });
      expect(present(byId.appModel.app).id).toBe('app-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws run-not-found for an unknown runId', async () => {
    await expect(resolveOrCreateRun({ runId: 'nonexistent' }))
      .rejects.toMatchObject({ code: 'run-not-found' });
  });

  it('throws invalid-event-log for a nonexistent path, not a raw ENOENT', async () => {
    await expect(resolveOrCreateRun({ source: { path: '/definitely/does/not/exist' } }))
      .rejects.toMatchObject({ code: 'invalid-event-log' });
  });

  // A local file or folder that isn't a decodable event log reports the same code a History
  // Server archive that fails to decode does, with the decode message kept.
  it.each([
    ['a file that is not an event log', (/** @type {string} */ dir) => { const p = join(dir, 'notes.txt'); writeFileSync(p, 'not json\nat all\n'); return p; }],
    ['a corrupt .gz', (/** @type {string} */ dir) => { const p = join(dir, 'run.gz'); writeFileSync(p, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4, 5, 6, 7])); return p; }],
    ['a corrupt .zstd', (/** @type {string} */ dir) => { const p = join(dir, 'run.zstd'); writeFileSync(p, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4, 5, 6, 7])); return p; }],
    ['a directory that is not a rolling event log', (/** @type {string} */ dir) => { writeFileSync(join(dir, 'a.txt'), 'x'); return dir; }],
  ])('throws invalid-event-log for %s', async (_label, make) => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-mcp-bad-'));
    try {
      const path = make(dir);
      const err = await resolveOrCreateRun({ source: { path } }).catch((e) => e);
      expect(err).toMatchObject({ code: 'invalid-event-log' });
      expect(err.message.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveOrCreateRun (SHS source)', () => {
  it('fetches, unzips, and decodes an SHS archive', async () => {
    const ndjson = '{"Event":"SparkListenerApplicationStart","App ID":"app-shs","App Name":"t","Timestamp":0}\n'
      + '{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n';
    const fetchImpl = shsZipFetch(ndjson);
    const { runId, appModel } = await resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_1' } },
      { fetchImpl },
    );
    expect(typeof runId).toBe('string');
    expect(present(appModel.app).id).toBe('app-shs');
  });

  it('surfaces upstream-unreachable on a connection failure', async () => {
    const fetchImpl = async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); };
    await expect(resolveOrCreateRun(
      // Distinct appId from sibling tests: same shsCacheKey would serve the cached appModel instead of re-fetching.
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_2' } },
      { fetchImpl },
    )).rejects.toMatchObject({ code: 'upstream-unreachable' });
  });

  it('rejects an SHS archive whose declared content-length exceeds the cap', async () => {
    const fetchImpl = async () => new Response(new ReadableStream({ start(c) { c.close(); } }), {
      status: 200, headers: { 'content-length': String(10 * 1024) },
    });
    await expect(resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_4' } },
      { fetchImpl, maxArchiveBytes: 1024 },
    )).rejects.toMatchObject({ code: 'archive-too-large' });
  });

  it('rejects a streamed SHS archive that exceeds the cap without a content-length', async () => {
    const fetchImpl = async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(2048)); c.close(); },
    }), { status: 200 });
    await expect(resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_5' } },
      { fetchImpl, maxArchiveBytes: 1024 },
    )).rejects.toMatchObject({ code: 'archive-too-large' });
  });

  it('rejects with upstream-unreachable when the archive body stalls past the idle timeout', async () => {
    // Emits one chunk then stalls forever: headers arrived, body went idle.
    // The attempt lookup gets a 404, so only the logs request stalls.
    /** @param {string | URL | Request} url */
    const fetchImpl = async (url) => (String(url).endsWith('/logs')
      ? new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(16)); } }), { status: 200 })
      : new Response(null, { status: 404 }));
    await expect(resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_6' } },
      { fetchImpl, idleTimeoutMs: 20 },
    )).rejects.toMatchObject({ code: 'upstream-unreachable' });
  });

  it('names source.attemptId for an application with several attempts, and that field picks one', async () => {
    const ndjson = '{"Event":"SparkListenerApplicationStart","App ID":"app-shs-two","App Name":"t","Timestamp":0}\n'
      + '{"Event":"SparkListenerApplicationEnd","Timestamp":100}\n';
    /** @param {string | URL | Request} url */
    const fetchImpl = async (url) => (String(url).endsWith('/logs')
      ? shsZipFetch(ndjson)()
      : Response.json({ id: 'application_1_7', attempts: [{ attemptId: '2' }, { attemptId: '1' }] }));
    await expect(resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_7' } },
      { fetchImpl },
    )).rejects.toMatchObject({
      code: 'invalid-argument',
      message: 'Application application_1_7 has 2 attempts: 2, 1. Pass source.attemptId to choose one.',
    });
    const { appModel } = await resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_7', attemptId: '2' } },
      { fetchImpl },
    );
    expect(present(appModel.app).id).toBe('app-shs-two');
  });

  it('surfaces invalid-event-log on a corrupt archive', async () => {
    const fetchImpl = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    await expect(resolveOrCreateRun(
      { source: { shsBaseUrl: 'http://shs:18080', appId: 'application_1_3' } },
      { fetchImpl },
    )).rejects.toMatchObject({ code: 'invalid-event-log' });
  });
});

describe('resolveOrCreateRun (cache eviction)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('evicts the oldest entry once the 9th distinct source is resolved (cap: 8)', async () => {
    const fixtures = Array.from({ length: 9 }, () => tmpEventLog());
    const spy = vi.spyOn(collectRunModule, 'collectRun');
    try {
      const runIds = [];
      for (const { path } of fixtures) {
        runIds.push((await resolveOrCreateRun({ source: { path } })).runId);
      }
      expect(spy).toHaveBeenCalledTimes(9);
      // The 1st source was never re-touched, so it's the oldest -> evicted by the 9th insert.
      const reResolved = await resolveOrCreateRun({ source: { path: fixtures[0].path } });
      expect(spy).toHaveBeenCalledTimes(10); // re-parsed, not served from cache
      expect(reResolved.runId).not.toBe(runIds[0]); // a fresh runId was minted
    } finally {
      for (const { dir } of fixtures) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evicts an entry once it has been idle past the 15-minute TTL', async () => {
    const { dir, path } = tmpEventLog();
    const spy = vi.spyOn(collectRunModule, 'collectRun');
    vi.useFakeTimers();
    try {
      const first = await resolveOrCreateRun({ source: { path } });
      vi.advanceTimersByTime(16 * 60 * 1000);
      const second = await resolveOrCreateRun({ source: { path } });
      expect(spy).toHaveBeenCalledTimes(2); // re-parsed after TTL expiry, not served from cache
      expect(second.runId).not.toBe(first.runId);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('diagnoseRun / getFindingEvidence', () => {
  it('returns the same findings buildEvidenceReport would produce for the same appModel', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const { findings } = diagnoseRun(runId);
      expect(Array.isArray(findings)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('also surfaces the recommendations rollup and cleanChecks list from buildEvidenceReport', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const { recommendations, cleanChecks, notRunChecks } = diagnoseRun(runId);
      expect(Array.isArray(recommendations)).toBe(true);
      expect(Array.isArray(notRunChecks)).toBe(true);
      for (const c of present(notRunChecks)) expect(typeof c.reason).toBe('string');
      expect(Array.isArray(cleanChecks)).toBe(true);
      expect(present(cleanChecks).length).toBeGreaterThan(0);
      for (const c of present(cleanChecks)) {
        expect(typeof c.type).toBe('string');
        expect(typeof c.tag).toBe('string');
        expect(typeof c.thresholdSummary).toBe('string');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws run-not-found for an unknown runId', () => {
    expect(() => diagnoseRun('nonexistent')).toThrow(expect.objectContaining({ code: 'run-not-found' }));
  });

  it('reports runComplete false and surfaces an incompleteRun finding for a truncated run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-3","App Name":"t","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const result = diagnoseRun(runId);
      expect(result.runComplete).toBe(false);
      expect(result.findings.some((f) => f.type === 'incompleteRun')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks up a specific finding by id, or throws finding-not-found', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const { findings } = diagnoseRun(runId);
      if (findings.length > 0) {
        const { finding } = getFindingEvidence(runId, present(findings[0].id));
        expect(finding.id).toBe(findings[0].id);
      }
      expect(() => getFindingEvidence(runId, 'not-a-real-id'))
        .toThrow(expect.objectContaining({ code: 'finding-not-found' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('diagnose_run and get_finding_evidence surface impactEstimate on the incompleteRun finding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-4","App Name":"t","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const { findings } = diagnoseRun(runId);
      const incomplete = fullRowOf(findings.find((f) => f.type === 'incompleteRun'));
      expect(incomplete).toBeDefined();
      expect(incomplete.impactEstimate).toEqual({ basis: 'informational', wallClock: null, estimateMethod: 'none', coreTimeMs: null });

      const { finding } = getFindingEvidence(runId, present(incomplete.id));
      expect(finding.impactEstimate).toEqual(incomplete.impactEstimate);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with { redact: true } threads through to buildEvidenceReport, pseudonymizing the app id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-mcp-redact-test","App Name":"t","Timestamp":0}\n');
    try {
      const { runId, appModel } = await resolveOrCreateRun({ source: { path } });
      const directRedacted = buildEvidenceReport(appModel, { redact: true }).json;
      expect(directRedacted.summary.app.id).toBe('app-1');
      expect(directRedacted.summary.app.id).not.toBe('app-mcp-redact-test');

      const redacted = diagnoseRun(runId, { redact: true });
      expect(redacted.findings).toEqual(directRedacted.findings);
      expect(redacted.recommendations).toEqual(directRedacted.recommendations);
      expect(redacted.cleanChecks).toEqual(directRedacted.cleanChecks);

      const plain = diagnoseRun(runId, { minBand: 'info' });
      expect(plain.findings).toEqual(buildEvidenceReport(appModel).json.findings);
      expect(redacted.findings.length).toBeGreaterThan(0);

      const evidenceRedacted = getFindingEvidence(runId, present(redacted.findings[0].id), { redact: true });
      expect(evidenceRedacted.finding).toEqual(directRedacted.findings[0]);
      const evidencePlain = getFindingEvidence(runId, present(redacted.findings[0].id));
      expect(evidencePlain.finding).toEqual(buildEvidenceReport(appModel).json.findings[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['omitted', undefined],
    ['an empty array', []],
  ])('omits summary/evidenceAvailability/detectors when include is %s', async (_label, include) => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const result = diagnoseRun(runId, include === undefined ? undefined : { include });
      expect(Object.keys(result).sort()).toEqual(
        ['app', 'cleanChecks', 'configPatch', 'effectiveConf', 'findings', 'findingsOmitted', 'metrics', 'notRunChecks', 'notesHidden', 'recommendations', 'runComplete', 'runId', 'verdict', 'view', 'writeTargets'].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** @type {('summary' | 'evidenceAvailability' | 'detectors')[]} */
  const INCLUDE_KEYS = ['summary', 'evidenceAvailability', 'detectors'];

  it.each(INCLUDE_KEYS)('adds %s matching buildEvidenceReport\'s own json field when requested alone', async (key) => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId, appModel } = await resolveOrCreateRun({ source: { path } });
      const direct = buildEvidenceReport(appModel).json;
      const result = diagnoseRun(runId, { include: [key] });
      expect(result[key]).toEqual(direct[key]);
      for (const other of INCLUDE_KEYS.filter((k) => k !== key)) {
        expect(result[other]).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits markdown when { markdown: true } is not requested', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const result = diagnoseRun(runId);
      expect('markdown' in result).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds markdown matching buildEvidenceReport\'s own markdown when { markdown: true }', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId, appModel } = await resolveOrCreateRun({ source: { path } });
      const direct = buildEvidenceReport(appModel);
      const result = diagnoseRun(runId, { markdown: true, minBand: 'info' });
      expect(result.markdown).toBe(direct.markdown);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds all three fields when all three are requested', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId, appModel } = await resolveOrCreateRun({ source: { path } });
      const direct = buildEvidenceReport(appModel).json;
      const result = diagnoseRun(runId, { include: ['summary', 'evidenceAvailability', 'detectors'] });
      expect(result.summary).toEqual(direct.summary);
      expect(result.evidenceAvailability).toEqual(direct.evidenceAvailability);
      expect(result.detectors).toEqual(direct.detectors);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('impactBand/type/stageId findings filter', () => {
    it('narrows findings by type, leaving recommendations/cleanChecks/summary full', async () => {
      const { dir, path } = tmpEventLogWithFindings();
      try {
        const { runId } = await resolveOrCreateRun({ source: { path } });
        const full = diagnoseRun(runId);
        const filtered = diagnoseRun(runId, { type: ['straggler'] });
        expect(filtered.findings).toHaveLength(1);
        expect(filtered.findings[0].type).toBe('straggler');
        expect(filtered.recommendations).toEqual(full.recommendations);
        expect(filtered.cleanChecks).toEqual(full.cleanChecks);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('narrows findings by stageId', async () => {
      const { dir, path } = tmpEventLogWithFindings();
      try {
        const { runId } = await resolveOrCreateRun({ source: { path } });
        const { findings } = diagnoseRun(runId, { stageId: 1, minBand: 'info' });
        // The fixture's one 2000ms task gates its whole 2000ms stage: straggler (the log carries no
        // data volume, so skew leaves the tail to it) and stageShape's taskStageSkew rule both fire.
        expect(findings.map((f) => f.type).sort()).toEqual(['stageShape', 'straggler']);
        expect(findings.every((f) => f.stageId === 1)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('narrows findings by impactBand, which can exclude every finding', async () => {
      const { dir, path } = tmpEventLogWithFindings();
      try {
        const { runId } = await resolveOrCreateRun({ source: { path } });
        const { findings } = diagnoseRun(runId, { impactBand: ['warning'] });
        expect(findings).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('combines impactBand/type/stageId as AND, matching buildEvidenceReport\'s findingsFilter directly', async () => {
      const { dir, path } = tmpEventLogWithFindings();
      try {
        const { runId, appModel } = await resolveOrCreateRun({ source: { path } });
        const direct = buildEvidenceReport(appModel, {
          findingsFilter: { impactBand: ['critical'], type: ['straggler'], stageId: 1 },
        }).json;
        const result = diagnoseRun(runId, { impactBand: ['critical'], type: ['straggler'], stageId: 1 });
        expect(result.findings).toEqual(direct.findings);
        expect(result.findings).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('view, minBand, maxFindings and finding keys', () => {
    /** @param {Parameters<typeof diagnoseRun>[1]} [opts] */
    async function diagnose(opts) {
      const { dir, path } = tmpEventLogWithFindings();
      try {
        const { runId } = await resolveOrCreateRun({ source: { path } });
        return diagnoseRun(runId, opts);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('gives every finding row a key built from its type, rule and stage fingerprint, the same on a rerun', async () => {
      const first = await diagnose({ minBand: 'info' });
      const second = await diagnose({ minBand: 'info' });
      expect(first.findings.map((f) => f.key)).toEqual(second.findings.map((f) => f.key));
      const straggler = first.findings.find((f) => f.type === 'straggler');
      // A stage's fingerprint is the key of its `metrics.stages` entry, so the two join without a table.
      const stages = present(first.metrics.stages);
      const fingerprint = Object.keys(stages).find((k) => stages[k].stageIds.includes(1));
      expect(present(straggler).key).toBe(`straggler|straggler|stage:${fingerprint}`);
      // A run-level finding has no stage to name.
      expect(present(first.findings.find((f) => f.type === 'memoryUtilization')).key).toMatch(/^memoryUtilization\|[^|]+\|run$/);
    });

    it('orders the compact view by the intent and adds an intentNote per row only when asked', async () => {
      const plain = await diagnose({ view: 'compact', minBand: 'info' });
      expect(plain).not.toHaveProperty('intent');
      expect(plain.findings.every((f) => !('intentNote' in f))).toBe(true);
      expect(plain.findings.map((f) => f.type)).toEqual(['straggler', 'memoryUtilization', 'stageShape']);
      const intent = await diagnose({ view: 'compact', minBand: 'info', intent: 'cost' });
      expect(intent.intent).toBe('cost');
      // The slow task holds a core 1,900 ms past the 100 ms its peers take; stageShape idles none; memoryUtilization has no core-time figure.
      expect(intent.findings.map((f) => [f.type, f.intentNote?.savings?.value ?? null])).toEqual([
        ['straggler', 1900], ['stageShape', 0], ['memoryUtilization', null],
      ]);
    });

    it('lists one short row per finding and leaves out the check lists in the compact view', async () => {
      const full = await diagnose({ view: 'full' });
      const compact = await diagnose({ view: 'compact' });
      expect(compact.view).toBe('compact');
      expect(full.view).toBe('full');
      expect(compact.findings.map((f) => f.id)).toEqual(full.findings.map((f) => f.id));
      for (const row of compact.findings) {
        for (const dropped of ['evidence', 'recommendation', 'remediation', 'impactEstimate']) expect(row).not.toHaveProperty(dropped);
      }
      expect('cleanChecks' in compact).toBe(false);
      expect('notRunChecks' in compact).toBe(false);
      for (const kept of ['verdict', 'recommendations', 'metrics', 'writeTargets']) expect(compact).toHaveProperty(kept);
      expect(compact.metrics).not.toHaveProperty('stages');
      expect(compact).not.toHaveProperty('effectiveConf');
      expect(full.metrics).toHaveProperty('stages');
      expect(full).toHaveProperty('effectiveConf');
      expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length);
    });

    it('adds the stage rows and effectiveConf to the compact view when include asks for them', async () => {
      const full = await diagnose({ view: 'full' });
      const stages = await diagnose({ view: 'compact', include: ['stages'] });
      expect(stages.metrics).toEqual(full.metrics);
      expect(stages).not.toHaveProperty('effectiveConf');
      const conf = await diagnose({ view: 'compact', include: ['effectiveConf'] });
      expect(conf.effectiveConf).toEqual(full.effectiveConf);
      expect(conf.metrics).not.toHaveProperty('stages');
    });

    it('adds effectiveConf, narrowed to confKeys, to the compact view without include', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
      try {
        const path = join(dir, 'eventlog');
        writeFileSync(path, [
          '{"Event":"SparkListenerApplicationStart","App ID":"app-conf","App Name":"t","Timestamp":0}',
          '{"Event":"SparkListenerEnvironmentUpdate","Spark Properties":{"spark.executor.memory":"4g","spark.sql.shuffle.partitions":"200"}}',
          '{"Event":"SparkListenerApplicationEnd","Timestamp":10}',
        ].join('\n') + '\n');
        const { runId } = await resolveOrCreateRun({ source: { path } });
        expect(diagnoseRun(runId, { view: 'compact' })).not.toHaveProperty('effectiveConf');
        const narrowed = diagnoseRun(runId, { view: 'compact', confKeys: ['spark.executor.memory'] });
        expect(present(narrowed.effectiveConf).values).toEqual({ 'spark.executor.memory': '4g' });
        const included = diagnoseRun(runId, { view: 'compact', include: ['effectiveConf'], confKeys: ['spark.executor.memory'] });
        expect(included.effectiveConf).toEqual(narrowed.effectiveConf);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('adds configPatch.rendered only when a platform is named', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
      try {
        const path = join(dir, 'eventlog');
        writeFileSync(path, [
          '{"Event":"SparkListenerApplicationStart","App ID":"app-patch","App Name":"t","Timestamp":0}',
          '{"Event":"SparkListenerApplicationEnd","Timestamp":10}',
        ].join('\n') + '\n');
        const { runId } = await resolveOrCreateRun({ source: { path } });
        expect(diagnoseRun(runId, { view: 'compact' }).configPatch).not.toHaveProperty('rendered');
        expect(diagnoseRun(runId, { view: 'compact', configPatchPlatform: 'glue' }).configPatch.rendered).toEqual({ platform: 'glue', text: '', skipped: [], skippedInAlternatives: [] });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('names the lead finding by leadFindingId only in the compact view and carries its full row in the full view', async () => {
      const compact = await diagnose({ view: 'compact' });
      expect(compact.verdict.steps.length).toBeGreaterThan(0);
      for (const step of compact.verdict.steps) {
        expect(step).not.toHaveProperty('leadFinding');
        expect(typeof step.leadFindingId).toBe('string');
      }

      const full = await diagnose({ view: 'full' });
      for (const step of full.verdict.steps) {
        const lead = present(step.leadFinding);
        expect(lead.id).toBe(step.leadFindingId);
        expect(lead.type).toBe(step.type);
        expect(lead).toHaveProperty('evidence');
      }
    });

    it('limits the rows with maxFindings and counts what it left out, keeping every step\'s lead row', async () => {
      const all = await diagnose({ view: 'compact', minBand: 'info' });
      const limited = await diagnose({ view: 'compact', minBand: 'info', maxFindings: 1 });
      expect(all.findings.length).toBeGreaterThan(1);
      expect(limited.findings).toEqual(all.findings.slice(0, 1));
      expect(limited.findingsOmitted).toBe(all.findings.length - 1);
      expect(all.findingsOmitted).toBe(0);
      expect(limited.verdict.steps).toEqual(all.verdict.steps);
      expect((await diagnose({ maxFindings: 0 })).findings).toEqual([]);
    });

    it('limits the rows to a band and the more severe ones with minBand', async () => {
      const all = await diagnose({ minBand: 'info' });
      const critical = await diagnose({ minBand: 'critical' });
      expect(critical.findings.every((f) => f.impactBand === 'critical')).toBe(true);
      const warningUp = await diagnose({ minBand: 'warning' });
      expect(warningUp.findings.every((f) => f.impactBand !== 'info')).toBe(true);
      expect((await diagnose({ minBand: 'info' })).findings).toEqual(all.findings);
    });

    it('leaves info findings out by default and counts them in notesHidden', async () => {
      const all = await diagnose({ minBand: 'info' });
      const byDefault = await diagnose();
      const infoCount = all.findings.filter((f) => f.impactBand === 'info').length;
      expect(infoCount).toBeGreaterThan(0);
      expect(byDefault.findings).toEqual(all.findings.filter((f) => f.impactBand !== 'info'));
      expect(byDefault.notesHidden).toBe(infoCount);
      expect(all.notesHidden).toBe(0);
      expect((await diagnose({ impactBand: ['info'] })).notesHidden).toBe(0);
    });

    it('limits the Markdown findings the same way', async () => {
      const { dir, path } = tmpEventLogWithFindings();
      try {
        const { runId } = await resolveOrCreateRun({ source: { path } });
        const { markdown } = diagnoseRun(runId, { markdown: true, maxFindings: 1 });
        expect(markdown).toContain('## Findings (1)');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('getFindingDocumentation', () => {
  it('returns name, detectionDoc, and tuningDoc for a type with both docs', () => {
    const doc = getFindingDocumentation('skew');
    expect(doc.type).toBe('skew');
    expect(doc.name).toBe('Task Skew');
    expect(doc.detectionDoc.tag).toBe('SKEW');
    expect(doc.detectionDoc.title).toBe('Task skew');
    expect(doc.detectionDoc.content.length).toBeGreaterThan(0);
    expect(doc.tuningDoc).not.toBeNull();
    expect(present(doc.tuningDoc).anchor).toBe('#bottleneck-skew');
    expect(present(doc.tuningDoc).content.length).toBeGreaterThan(0);
  });

  it('injects the detector thresholds table at the marker of the spill page', () => {
    const content = present(getFindingDocumentation('spill').tuningDoc).content;
    expect(content).not.toContain('<!-- detector:');
    expect(content).toContain('| High disk spill, largest task | 1 GiB |');
  });

  it('resolves stageShape\'s tuning doc to the skew page it is a sub-anchor of', () => {
    const doc = getFindingDocumentation('stageShape');
    expect(doc.tuningDoc).not.toBeNull();
    expect(present(doc.tuningDoc).anchor).toBe('#bottleneck-stage-shape');
    // Same vendored content as skew's own tuning doc (one upstream page).
    expect(present(doc.tuningDoc).content).toBe(present(getFindingDocumentation('skew').tuningDoc).content);
  });

  it('resolves speculationWaste\'s tuning doc to the straggler page its sub-anchor lives on', () => {
    const doc = getFindingDocumentation('speculationWaste');
    expect(present(doc.tuningDoc).anchor).toBe('#bottleneck-speculation-waste');
    expect(present(doc.tuningDoc).content).toBe(present(getFindingDocumentation('straggler').tuningDoc).content);
    expect(present(doc.tuningDoc).content).toContain('{#bottleneck-speculation-waste}');
  });

  it('falls back to the owning chapter for a sub-anchor hosted on a chapter page', () => {
    const doc = getFindingDocumentation('autoscalingChurn');
    expect(doc.tuningDoc).not.toBeNull();
    expect(present(doc.tuningDoc).anchor).toBe('#bottleneck-autoscaling-churn');
    expect(present(doc.tuningDoc).content).toBe(getReferenceDoc('#cluster-config').content);
    expect(present(doc.tuningDoc).content).toContain('{#bottleneck-autoscaling-churn}');
  });

  it('returns tuningDoc: null for a type whose docAnchorForType is ambiguous', () => {
    const doc = getFindingDocumentation('configAudit');
    expect(doc.detectionDoc.content.length).toBeGreaterThan(0);
    expect(doc.tuningDoc).toBeNull();
  });

  it('resolves a detector-level type to the documentation of the types it emits', () => {
    const doc = getFindingDocumentation('broadcastSizing');
    expect(doc.type).toBe('broadcastSizing');
    expect(doc.name).toBe('Oversized Broadcast Join / Missed Broadcast Join');
    expect(doc.detectionDoc).toEqual(getFindingDocumentation('underBroadcast').detectionDoc);
    expect(doc.detectionDoc.tag).toBe('PLAN');
    expect(doc.tuningDoc).not.toBeNull();
    expect(present(doc.tuningDoc).anchor).toBe('#bottleneck-broadcast-sizing');
    expect(doc.tuningDoc).toEqual(getFindingDocumentation('overBroadcast').tuningDoc);
  });

  it('throws invalid-type for an unknown finding type', () => {
    expect(() => getFindingDocumentation('zetaSignal')).toThrow();
    try {
      getFindingDocumentation('zetaSignal');
    } catch (err) {
      expect(/** @type {{ code?: string }} */ (err).code).toBe('invalid-type');
      expect(/** @type {Error} */ (err).message).toMatch(/Valid types: .*skew.*and \d+ more \(call list_detectors for every type\)/);
    }
  });
});

describe('getRunSummary', () => {
  it('reports counts and duration for a complete run', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const summary = getRunSummary(runId);
      expect(summary.app.id).toBe('app-1');
      expect(summary.stageCount).toBe(0);
      expect(summary.durationMs).toBe(100);
      expect(summary.executorCount).toEqual({ added: 0, removed: 0 });
      expect(summary.runShape).toMatchObject({ wallClockMs: 100, etlPhasesMs: null, peakBusyCores: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports durationMs null when the app interval is incomplete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-2","App Name":"t","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      expect(getRunSummary(runId).durationMs).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports how the run ended: failed/total jobs and the first line of the failure reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, [
      { Event: 'SparkListenerApplicationStart', 'App ID': 'app-3', 'App Name': 't', Timestamp: 0 },
      { Event: 'SparkListenerJobStart', 'Job ID': 0, 'Submission Time': 1, 'Stage IDs': [] },
      { Event: 'SparkListenerJobEnd', 'Job ID': 0, 'Completion Time': 2, 'Job Result': { Result: 'JobSucceeded' } },
      { Event: 'SparkListenerJobStart', 'Job ID': 1, 'Submission Time': 3, 'Stage IDs': [] },
      { Event: 'SparkListenerJobEnd', 'Job ID': 1, 'Completion Time': 4, 'Job Result': { Result: 'JobFailed', Exception: { Message: 'Job aborted: boom\n\tat Foo.bar' } } },
      { Event: 'SparkListenerApplicationEnd', Timestamp: 10 },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const summary = getRunSummary(runId);
      expect(summary).toMatchObject({ failedJobs: 1, totalJobs: 2, failureReason: 'Job aborted: boom', failureReasonStageId: null });
      expect(present(diagnoseRun(runId, { include: ['summary'] }).summary).outcome).toEqual({
        failedJobs: 1, totalJobs: 2, failureReason: 'Job aborted: boom', failureReasonStageId: null,
      });
      expect(diagnoseRun(runId, { markdown: true }).markdown).toContain("- Outcome: 1 of 2 jobs failed. Spark's recorded reason: Job aborted: boom");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports runComplete true for a complete run', async () => {
    const { dir, path } = tmpEventLog();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      expect(getRunSummary(runId).runComplete).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports runComplete false when the app interval is incomplete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-2","App Name":"t","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      expect(getRunSummary(runId).runComplete).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports runComplete exactly when the run has no incompleteRun finding', async () => {
    const start = '{"Event":"SparkListenerApplicationStart","App ID":"app-1","App Name":"t","Timestamp":0}\n';
    const end = '{"Event":"SparkListenerApplicationEnd","Timestamp":1000}\n';
    const logs = {
      complete: start + end,
      truncated: start,
      // An application start with no timestamp: nothing says the capture was cut short.
      noStartTime: '{"Event":"SparkListenerApplicationStart","App ID":"app-1","App Name":"t"}\n',
    };
    for (const [name, content] of Object.entries(logs)) {
      const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
      const path = join(dir, 'eventlog');
      writeFileSync(path, content);
      try {
        const { runId } = await resolveOrCreateRun({ source: { path } });
        const diagnosis = diagnoseRun(runId);
        const hasFinding = diagnosis.findings.some((f) => f.type === 'incompleteRun');
        expect(diagnosis.runComplete, name).toBe(!hasFinding);
        expect(getRunSummary(runId).runComplete, name).toBe(!hasFinding);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('reports app.attemptId when the log names one, and null as diagnose_run does otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const withAttempt = join(dir, 'with-attempt');
    const withoutAttempt = join(dir, 'without-attempt');
    /** @param {string} extra */
    const start = (extra) => `{"Event":"SparkListenerApplicationStart","App ID":"app-summary-attempt","App Name":"t","Timestamp":0${extra}}\n`;
    writeFileSync(withAttempt, start(',"App Attempt ID":"2"'));
    writeFileSync(withoutAttempt, start(''));
    try {
      const a = await resolveOrCreateRun({ source: { path: withAttempt } });
      const b = await resolveOrCreateRun({ source: { path: withoutAttempt } });
      expect(getRunSummary(a.runId).app.attemptId).toBe('2');
      expect(getRunSummary(a.runId, { redact: true }).app.attemptId).toBe('2');
      expect(getRunSummary(b.runId).app.attemptId).toBeNull();
      expect(getRunSummary(b.runId).app.attemptId).toBe(diagnoseRun(b.runId).app.attemptId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pseudonymizes app.id with { redact: true }, leaves it as-is otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-summary-redact-test","App Name":"t","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      expect(getRunSummary(runId).app.id).toBe('app-summary-redact-test');
      expect(getRunSummary(runId, { redact: false }).app.id).toBe('app-summary-redact-test');
      expect(getRunSummary(runId, { redact: true }).app.id).toBe('app-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // diagnose_run and get_run_summary redact the app name the way list_runs does: it takes the
  // app id's pseudonym, in the summary, the verdict's copy text and the Markdown report alike.
  it('replaces app.name with the app id pseudonym under { redact: true } in both report tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-name-redact-test","App Name":"orders-nightly-rollup","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      expect(getRunSummary(runId).app.name).toBe('orders-nightly-rollup');
      expect(getRunSummary(runId, { redact: true }).app.name).toBe('app-1');
      const report = diagnoseRun(runId, { redact: true, include: ['summary'], markdown: true });
      expect(present(report.summary).app.name).toBe('app-1');
      expect(JSON.stringify(report)).not.toContain('orders-nightly-rollup');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pseudonymizes a host-shaped app.name with { redact: true }, leaves sparkVersion untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path,
      '{"Event":"SparkListenerLogStart","Spark Version":"3.5.0"}\n'
      + '{"Event":"SparkListenerApplicationStart","App ID":"app-summary-name-redact-test","App Name":"ip-10-20-30-40","Timestamp":0}\n');
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const plain = getRunSummary(runId);
      expect(plain.app.name).toBe('ip-10-20-30-40');

      const redacted = getRunSummary(runId, { redact: true });
      expect(redacted.app.name).not.toBe('ip-10-20-30-40');
      expect(redacted.app.name).toBe(redacted.app.id);
      expect(redacted.app.sparkVersion).toBe(plain.app.sparkVersion);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// One stage, 10 tasks; the last task finishes at `stragglerFinishTime` (the
// other 9 always finish at 100ms), so a high enough value trips the straggler
// detector while a low one (matching the fast tasks) does not.
/** @param {string} appId @param {string} stageName @param {number} stragglerFinishTime */
function tmpEventLogWithStage(appId, stageName, stragglerFinishTime) {
  const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
  const path = join(dir, 'eventlog');
  const lines = [
    `{"Event":"SparkListenerApplicationStart","App ID":"${appId}","App Name":"t","Timestamp":0}`,
    `{"Event":"SparkListenerStageSubmitted","Stage Info":{"Stage ID":1,"Stage Name":"${stageName}","Number of Tasks":10}}`,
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
    'Task Info': { 'Task ID': 9, 'Launch Time': 0, 'Finish Time': stragglerFinishTime, Failed: false, Killed: false, Speculative: false },
    'Task Metrics': { 'Executor Run Time': stragglerFinishTime, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0 },
  }));
  lines.push(`{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"${stageName}","Number of Tasks":10,"Completion Time":${stragglerFinishTime}}}`);
  lines.push(`{"Event":"SparkListenerApplicationEnd","Timestamp":${stragglerFinishTime}}`);
  writeFileSync(path, `${lines.join('\n')}\n`);
  return { dir, path };
}

/** @param {string} appId @param {number} endTime */
function tmpEventLogWithDuration(appId, endTime) {
  const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
  const path = join(dir, 'eventlog');
  writeFileSync(path,
    `{"Event":"SparkListenerApplicationStart","App ID":"${appId}","App Name":"t","Timestamp":0}\n`
    + `{"Event":"SparkListenerApplicationEnd","Timestamp":${endTime}}\n`);
  return { dir, path };
}

describe('compareRuns with autoBaseline', () => {
  const SHS = 'http://auto-baseline.example.test:18080';
  const listing = [
    { id: 'application_0_0001', name: 'nightly', attempts: [{ startTime: '2026-03-01T00:00:00.000GMT', completed: true }] },
    { id: 'application_0_0002', name: 'nightly', attempts: [{ startTime: '2026-03-02T00:00:00.000GMT', completed: true }] },
    { id: 'application_0_0003', name: 'weekly', attempts: [{ startTime: '2026-03-03T00:00:00.000GMT', completed: true }] },
  ];
  /** @type {Record<string, string>} */
  const logOf = { application_0_0001: 'app-a', application_0_0002: 'app-b', application_0_0003: 'app-c' };

  /** Serves the listing and, for a log request, the log whose duration is the application's number. */
  function stubShs() {
    const fetchStub = vi.fn(async (/** @type {string | URL | Request} */ url) => {
      const { pathname } = new URL(String(url));
      if (pathname === '/api/v1/applications') return Response.json(listing);
      const appId = pathname.split('/')[4];
      const dir = tmpEventLogWithDuration(logOf[appId], 1000 * Number(appId.slice(-1)));
      try {
        return await shsZipFetch(readFileSync(dir.path, 'utf8'))();
      } finally {
        rmSync(dir.dir, { recursive: true, force: true });
      }
    });
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  }
  afterEach(() => vi.unstubAllGlobals());

  it('compares sourceB against the most recent earlier run of the same name and names the pick', async () => {
    stubShs();
    const result = await compareRuns({}, { source: { shsBaseUrl: SHS, appId: 'application_0_0002' } }, { autoBaseline: true });
    if ('run' in result) throw new Error('expected a comparison');
    expect(result.baselineSelection?.baseline).toEqual({ shsBaseUrl: `${SHS}/`, appId: 'application_0_0001' });
    expect(result.baselineApp?.id).toBe('app-a');
    expect(result.candidateApp?.id).toBe('app-b');
  });

  it.each([
    ['a baseline is found', 'application_0_0002', 'Baseline application_0_0001: '],
    ['no baseline fits', 'application_0_0003', 'No baseline: '],
  ])('starts the Markdown with the reason when %s', async (_label, appId, start) => {
    stubShs();
    const result = await compareRuns({}, { source: { shsBaseUrl: SHS, appId } }, { autoBaseline: true, markdown: true });
    expect(result.markdown?.startsWith(start)).toBe(true);
  });

  it('analyzes sourceB alone, giving the reason, when no earlier run has the same name', async () => {
    stubShs();
    const result = await compareRuns({}, { source: { shsBaseUrl: SHS, appId: 'application_0_0003' } }, { autoBaseline: true });
    if (!('run' in result)) throw new Error('expected the run analyzed alone');
    expect(result.baselineSelection.baseline).toBeUndefined();
    expect(result.baselineSelection.reason).toContain('named "weekly"');
    expect(result).not.toHaveProperty('baselineRunId');
    expect(result).not.toHaveProperty('verdict');
    expect(result.run).toMatchObject({ runId: result.candidateRunId, view: 'compact', app: { id: 'app-c' } });
  });

  it.each([
    ['a baseline is found', 'application_0_0002'],
    ['no baseline fits', 'application_0_0003'],
  ])('with redact, names no app id, job name, start time or server when %s', async (_label, appId) => {
    stubShs();
    const result = await compareRuns({}, { source: { shsBaseUrl: SHS, appId } }, { autoBaseline: true, redact: true });
    const text = JSON.stringify(result);
    for (const secret of ['application_0_000', '"nightly"', '"weekly"', '2026-03', 'auto-baseline.example.test']) {
      expect(text).not.toContain(secret);
    }
  });

  it.each([
    ['a baseline source', { source: { path: '/x' } }, { source: { shsBaseUrl: SHS, appId: 'application_0_0002' } }],
    ['a baseline run id', { runId: 'r' }, { source: { shsBaseUrl: SHS, appId: 'application_0_0002' } }],
    ['a path candidate', {}, { source: { path: '/x' } }],
    ['a run id candidate', {}, { runId: 'r' }],
  ])('refuses %s', async (_label, a, b) => {
    const fetchStub = stubShs();
    await expect(compareRuns(a, b, { autoBaseline: true })).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe('compareRuns', () => {
  it('compares two path-sourced runs by wall-clock duration', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const result = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } });
      expect(typeof result.baselineRunId).toBe('string');
      expect(typeof result.candidateRunId).toBe('string');
      expect(result.findings).toEqual({ introduced: [], resolved: [], changed: [] });
      const wallClock = present(result.metrics.find((m) => m.key === 'wallClock'));
      expect(wallClock.baseline).toBe(2000);
      expect(wallClock.candidate).toBe(1000);
      expect(wallClock.direction).toBe('improvement');
      expect(result.verdict).toEqual({
        title: 'Same configuration and plan. Output was not compared. Time differs by 1.0s (50%), and no measured factor explains it.',
        tone: 'better',
        sentences: [],
      });
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('returns stagePairs only when asked for through include', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const summary = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } });
      expect(summary).not.toHaveProperty('stagePairs');
      expect(summary).toMatchObject({
        comparisonSchemaVersion: 1, replanned: [], runtimeCoverage: null,
        executionAlignment: { baseExecutions: 0, candExecutions: 0, pairedExecutions: 0, bounded: false, agreement: null, accepted: true },
      });
      expect(summary.unmatched).toEqual({ baseStageIds: [], candStageIds: [] });
      const full = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } }, { include: ['stagePairs'] });
      expect(full.stagePairs).toEqual([]);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('accepts a mix of source and runId for either side', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const { runId: runIdB } = await resolveOrCreateRun({ source: { path: b.path } });
      const result = await compareRuns({ source: { path: a.path } }, { runId: runIdB });
      expect(result.candidateRunId).toBe(runIdB);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('names the tuned thresholds in its markdown, as diagnose_run does', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const thresholds = parseThresholdOverrides({ skew: { ratioWarn: 2 } });
      const tuned = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } }, { markdown: true, thresholds });
      expect(tuned.tunedThresholds).toEqual({ skew: { ratioWarn: { value: 2, default: 3 } } });
      expect(tuned.markdown).toContain('- Tuned thresholds (both runs): skew ratioWarn 2 (default 3).');
      const plain = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } }, { markdown: true });
      expect(plain.markdown).not.toContain('Tuned thresholds');
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('with { redact: true } leaves output unchanged when no host/IP data is present', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const plain = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } });
      const redacted = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } }, { redact: true });
      expect(redacted).toEqual(plain);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('with { redact: true } pseudonymizes host/IP tokens embedded in a delta finding\'s stage names', async () => {
    const baseline = tmpEventLogWithStage('app-a', 's1', 100);
    const candidate = tmpEventLogWithStage('app-b', 'collect at ip-10-1-2-3.ec2.internal.scala:42', 2000);
    try {
      const plain = await compareRuns({ source: { path: baseline.path } }, { source: { path: candidate.path } });
      const introduced = present(plain.findings.introduced.find((f) => f.stages.length > 0));
      expect(introduced.stages[0]).toContain('ip-10-1-2-3.ec2.internal');

      const redacted = await compareRuns({ source: { path: baseline.path } }, { source: { path: candidate.path } }, { redact: true });
      const redactedIntroduced = present(redacted.findings.introduced.find((f) => f.rule === introduced.rule));
      expect(redactedIntroduced.stages[0]).not.toContain('ip-10-1-2-3.ec2.internal');
      expect(redactedIntroduced.stages[0]).toMatch(/host-\d+/);
    } finally {
      rmSync(baseline.dir, { recursive: true, force: true });
      rmSync(candidate.dir, { recursive: true, force: true });
    }
  });

  it('omits markdown when { markdown: true } is not requested', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const result = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } });
      expect('markdown' in result).toBe(false);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('adds markdown matching renderComparisonMarkdown\'s output when { markdown: true }', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const result = await compareRuns(
        { source: { path: a.path } }, { source: { path: b.path } }, { markdown: true },
      );
      expect(typeof result.markdown).toBe('string');
      expect(result.markdown).toMatch(/^\n## Comparison to baseline\n/);
      expect(result.markdown).toMatch(/- matched stage coverage:/);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });
});

const NO_FAILED_JOBS_PASS = { name: 'no-failed-jobs', status: 'pass', detail: 'No job failed.' };

/** A finished log with one succeeded job and one failed job.
 * @param {string} appId */
function tmpEventLogWithFailedJob(appId) {
  const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
  const path = join(dir, 'eventlog');
  const lines = [
    { Event: 'SparkListenerApplicationStart', 'App ID': appId, 'App Name': 't', Timestamp: 0 },
    { Event: 'SparkListenerJobStart', 'Job ID': 0, 'Submission Time': 10, 'Stage IDs': [], Properties: {} },
    { Event: 'SparkListenerJobEnd', 'Job ID': 0, 'Completion Time': 20, 'Job Result': { Result: 'JobSucceeded' } },
    { Event: 'SparkListenerJobStart', 'Job ID': 1, 'Submission Time': 30, 'Stage IDs': [], Properties: {} },
    { Event: 'SparkListenerJobEnd', 'Job ID': 1, 'Completion Time': 40, 'Job Result': { Result: 'JobFailed', Exception: { Message: 'boom' } } },
    { Event: 'SparkListenerApplicationEnd', Timestamp: 1000 },
  ];
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return { dir, path };
}

describe('evaluateBudgetsForRun', () => {
  it('reports a run with a failed job as violated, with no budgets set', async () => {
    const { dir, path } = tmpEventLogWithFailedJob('app-f');
    try {
      const { results, violated, inconclusive } = await evaluateBudgetsForRun({ source: { path } }, {});
      expect(results).toEqual([{ name: 'no-failed-jobs', status: 'violation', detail: '1 job failed (job id 1).' }]);
      expect(violated).toBe(true);
      expect(inconclusive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks the candidate for failed jobs, not the baseline, when given two runs', async () => {
    const baseline = tmpEventLogWithFailedJob('app-f');
    const candidate = tmpEventLogWithDuration('app-b', 1000);
    try {
      const { results, violated } = await evaluateBudgetsForRun(
        { source: { path: baseline.path } }, {}, { source: { path: candidate.path } },
      );
      expect(results).toEqual([NO_FAILED_JOBS_PASS]);
      expect(violated).toBe(false);
    } finally {
      rmSync(baseline.dir, { recursive: true, force: true });
      rmSync(candidate.dir, { recursive: true, force: true });
    }
  });

  it('evaluates a single-run budget against a freshly resolved source', async () => {
    const { dir, path } = tmpEventLogWithDuration('app-a', 1000);
    try {
      const evaluated = await evaluateBudgetsForRun(
        { source: { path } }, { maxRuntimeMs: 500 },
      );
      const { candidateRunId, results, violated, inconclusive } = evaluated;
      expect(typeof candidateRunId).toBe('string');
      expect(evaluated).not.toHaveProperty('baselineRunId');
      expect(evaluated).not.toHaveProperty('runId');
      expect(results).toEqual([{ name: 'max-runtime', status: 'violation', detail: 'Runtime 1000ms exceeds budget 500ms.' }, NO_FAILED_JOBS_PASS]);
      expect(violated).toBe(true);
      expect(inconclusive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes a single-run budget within range', async () => {
    const { dir, path } = tmpEventLogWithDuration('app-a', 1000);
    try {
      const { results, violated } = await evaluateBudgetsForRun({ source: { path } }, { maxRuntimeMs: 5000 });
      expect(results).toEqual([{ name: 'max-runtime', status: 'pass', detail: 'Runtime 1000ms within budget 5000ms.' }, NO_FAILED_JOBS_PASS]);
      expect(violated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses a cached runId instead of re-resolving a source', async () => {
    const { dir, path } = tmpEventLogWithDuration('app-a', 1000);
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const result = await evaluateBudgetsForRun({ runId }, { maxRuntimeMs: 5000 });
      expect(result.candidateRunId).toBe(runId);
      expect(result.violated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves a second run and evaluates a regression budget against it', async () => {
    const a = tmpEventLogWithDuration('app-a', 1000);
    const b = tmpEventLogWithDuration('app-b', 2000);
    try {
      const { baselineRunId, candidateRunId, results, violated } = await evaluateBudgetsForRun(
        { source: { path: a.path } }, { maxRegressionPct: 10 }, { source: { path: b.path } },
      );
      expect(typeof baselineRunId).toBe('string');
      expect(typeof candidateRunId).toBe('string');
      expect(results).toEqual([{
        name: 'max-regression', metric: 'wallClock', status: 'violation',
        detail: 'Metric "wallClock" regressed 100.0%, exceeding budget 10%.',
      }, NO_FAILED_JOBS_PASS]);
      expect(violated).toBe(true);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('applies absolute budgets to the candidate run, not the baseline, when given two runs', async () => {
    const baseline = tmpEventLogWithDuration('app-a', 1000);
    const candidate = tmpEventLogWithDuration('app-b', 2000);
    try {
      const { runId: baselineId } = await resolveOrCreateRun({ source: { path: baseline.path } });
      const { runId: candidateId } = await resolveOrCreateRun({ source: { path: candidate.path } });
      const result = await evaluateBudgetsForRun({ runId: baselineId }, { maxRuntimeMs: 1500 }, { runId: candidateId });
      expect(result).toEqual({
        baselineRunId: baselineId,
        candidateRunId: candidateId,
        results: [{ name: 'max-runtime', status: 'violation', detail: 'Runtime 2000ms exceeds budget 1500ms.' }, NO_FAILED_JOBS_PASS],
        violated: true,
        inconclusive: false,
      });
    } finally {
      rmSync(baseline.dir, { recursive: true, force: true });
      rmSync(candidate.dir, { recursive: true, force: true });
    }
  });

  it('reports run-complete inconclusive for a run with no ApplicationEnd, even with no budgets set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const path = join(dir, 'eventlog');
    writeFileSync(path, '{"Event":"SparkListenerApplicationStart","App ID":"app-i","App Name":"t","Timestamp":0}\n');
    try {
      const { results, violated, inconclusive } = await evaluateBudgetsForRun({ source: { path } }, {});
      expect(results).toMatchObject([{ name: 'no-failed-jobs', status: 'pass' }, { name: 'run-complete', status: 'inconclusive' }]);
      expect(violated).toBe(false);
      expect(inconclusive).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks the candidate, not the baseline, for run-complete when given two runs', async () => {
    const baselineDir = mkdtempSync(join(tmpdir(), 'sparkforensics-mcp-'));
    const baselinePath = join(baselineDir, 'eventlog');
    writeFileSync(baselinePath, '{"Event":"SparkListenerApplicationStart","App ID":"app-i","App Name":"t","Timestamp":0}\n');
    const candidate = tmpEventLogWithDuration('app-b', 1000);
    try {
      const { results, inconclusive } = await evaluateBudgetsForRun(
        { source: { path: baselinePath } }, {}, { source: { path: candidate.path } },
      );
      expect(results).toEqual([NO_FAILED_JOBS_PASS]);
      expect(inconclusive).toBe(false);
    } finally {
      rmSync(baselineDir, { recursive: true, force: true });
      rmSync(candidate.dir, { recursive: true, force: true });
    }
  });

  it('passes a fail-on-introduced budget when the candidate introduces no matching findings', async () => {
    const a = tmpEventLogWithDuration('app-a', 1000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const { results, violated } = await evaluateBudgetsForRun(
        { source: { path: a.path } }, { failOnIntroduced: 'all' }, { source: { path: b.path } },
      );
      expect(results).toEqual([{ name: 'fail-on-introduced', status: 'pass', detail: 'No introduced findings match "all".' }, NO_FAILED_JOBS_PASS]);
      expect(violated).toBe(false);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('reports max-regression as inconclusive with no second run resolved', async () => {
    const { dir, path } = tmpEventLogWithDuration('app-a', 1000);
    try {
      const { results, inconclusive, violated } = await evaluateBudgetsForRun({ source: { path } }, { maxRegressionPct: 10 });
      expect(results).toEqual([{
        name: 'max-regression', metric: 'wallClock', status: 'inconclusive', detail: 'No baseline comparison available to evaluate this budget.',
      }, NO_FAILED_JOBS_PASS]);
      expect(inconclusive).toBe(true);
      expect(violated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws run-not-found for an unknown runId', async () => {
    await expect(evaluateBudgetsForRun({ runId: 'nonexistent' }, { maxRuntimeMs: 5000 }))
      .rejects.toMatchObject({ code: 'run-not-found' });
  });

  it('rejects regressionMetric set without maxRegressionPct instead of silently skipping the check', async () => {
    const { dir, path } = tmpEventLogWithDuration('app-a', 1000);
    try {
      await expect(evaluateBudgetsForRun({ source: { path } }, { regressionMetric: 'shuffleSpill' }))
        .rejects.toMatchObject({ code: 'invalid-argument', message: 'regressionMetric requires maxRegressionPct.' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws run-not-found for an unknown runIdB', async () => {
    const { dir, path } = tmpEventLogWithDuration('app-a', 1000);
    try {
      await expect(evaluateBudgetsForRun({ source: { path } }, { maxRegressionPct: 10 }, { runId: 'nonexistent' }))
        .rejects.toMatchObject({ code: 'run-not-found' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('diagnoseRun run blocks', () => {
  it('returns the write targets, per-stage metrics and effective conf the CLI report carries', async () => {
    const { dir, path } = tmpEventLogWithFindings();
    try {
      const { runId } = await resolveOrCreateRun({ source: { path } });
      const result = diagnoseRun(runId);
      expect(result.writeTargets).toEqual(buildEvidenceReport((await resolveOrCreateRun({ runId })).appModel, { markdown: false }).json.writeTargets);
      expect(result.metrics).toMatchObject({ schemaVersion: expect.any(Number) });
      expect(result.effectiveConf).toMatchObject({ schemaVersion: expect.any(Number) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('compareRuns CLI-named fields', () => {
  it('reports metrics and findings, without the removed metricDeltas and findingsDelta', async () => {
    const a = tmpEventLogWithDuration('app-a', 2000);
    const b = tmpEventLogWithDuration('app-b', 1000);
    try {
      const result = await compareRuns({ source: { path: a.path } }, { source: { path: b.path } });
      expect(result.metrics.find((m) => m.key === 'wallClock')).toMatchObject({ baseline: 2000, candidate: 1000 });
      expect(result).not.toHaveProperty('metricDeltas');
      expect(result).not.toHaveProperty('findingsDelta');
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });
});

describe('evaluateBudgetsForRun several regression budgets', () => {
  it('evaluates every budget in regressionBudgets next to the maxRegressionPct pair', async () => {
    const a = tmpEventLogWithDuration('app-a', 1000);
    const b = tmpEventLogWithDuration('app-b', 2000);
    try {
      const { results } = await evaluateBudgetsForRun(
        { source: { path: a.path } },
        { maxRegressionPct: 10, regressionBudgets: [{ metric: 'gcTime', maxPct: 5 }, { metric: 'taskCount', maxPct: 5 }] },
        { source: { path: b.path } },
      );
      expect(results.map((r) => [r.name, r.metric, r.status])).toEqual([
        ['max-regression', 'wallClock', 'violation'],
        ['max-regression', 'gcTime', expect.any(String)],
        ['max-regression', 'taskCount', 'inconclusive'],
        ['no-failed-jobs', undefined, 'pass'],
      ]);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  it('refuses a metric budgeted twice, as the CLI does', async () => {
    const a = tmpEventLogWithDuration('app-a', 1000);
    const b = tmpEventLogWithDuration('app-b', 2000);
    try {
      await expect(evaluateBudgetsForRun(
        { source: { path: a.path } },
        { maxRegressionPct: 10, regressionBudgets: [{ metric: 'wallClock', maxPct: 5 }] },
        { source: { path: b.path } },
      )).rejects.toThrow(/Metric "wallClock" has two regression budgets/);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });
});

describe('budgets on a redacted comparison', () => {
  // The CLI budgets the redacted comparison; evaluate_budgets has no redact input and budgets the
  // raw one. That is only safe while redaction cannot move a result.
  it('gives the same results for the raw and the redacted comparison, with host tokens in stage names', async () => {
    const baseline = tmpEventLogWithStage('app-a', 's1', 100);
    const candidate = tmpEventLogWithStage('app-b', 'collect at ip-10-1-2-3.ec2.internal.scala:42', 2000);
    try {
      /** @param {string} path */
      const prepare = async (path) => {
        const run = await analyzedRunFrom(path);
        return { appModel: run.appModel, catalog: run.catalog };
      };
      const base = await prepare(baseline.path);
      const cand = await prepare(candidate.path);
      const raw = buildComparisonOutput({ label: 'baseline', ...base }, { label: 'candidate', ...cand }).comparison;
      const redacted = buildComparisonOutput({ label: 'baseline', ...base }, { label: 'candidate', ...cand }, { redact: true }).comparison;
      // Precondition: redaction did change the comparison, and there is an introduced finding to budget.
      expect(JSON.stringify(redacted)).not.toBe(JSON.stringify(raw));
      expect(raw.findings.introduced.length).toBeGreaterThan(0);

      const budgets = {
        maxRegressionPct: 0, regressionBudgets: COMPARISON_METRIC_KEYS.map((metric) => ({ metric, maxPct: 0 })).filter((b) => b.metric !== 'wallClock'),
        failOnIntroduced: 'all',
      };
      /** @param {NonNullable<Parameters<typeof evaluateBudgets>[0]['comparison']>} comparison */
      const run = (comparison) => evaluateBudgets({ appModel: cand.appModel, catalog: cand.catalog, budgets, comparison });
      expect(run(redacted)).toEqual(run(raw));
      expect(run(raw).violated).toBe(true);
    } finally {
      rmSync(baseline.dir, { recursive: true, force: true });
      rmSync(candidate.dir, { recursive: true, force: true });
    }
  });
});

describe('skipped lines in MCP output', () => {
  // A complete log whose 6 TaskEnd lines are replaced by a truncated JSON fragment.
  /** @param {string} path */
  function corruptLog(path) {
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    let replaced = 0;
    const damaged = lines.map((line) => (line.includes('SparkListenerTaskEnd') && replaced++ < 6 ? '{corrupt' : line));
    writeFileSync(path, `${damaged.join('\n')}\n`);
  }

  it.each([
    ['a damaged log', true, 6],
    ['a clean log', false, 0],
  ])('reports the count through summary, diagnose_run and the budget gate for %s', async (_label, damage, expected) => {
    const { dir, path } = tmpEventLogWithFindings();
    try {
      if (damage) corruptLog(path);
      const { runId } = await resolveOrCreateRun({ source: { path } });
      expect(getRunSummary(runId).skippedLines).toBe(expected);
      expect(present(diagnoseRun(runId, { include: ['summary'] }).summary).skippedLines).toBe(expected);
      const { results, violated, inconclusive } = await evaluateBudgetsForRun({ runId }, {});
      expect(results.some((r) => r.name === 'parse-incomplete')).toBe(damage);
      expect(violated).toBe(false);
      expect(inconclusive).toBe(damage);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names a damaged baseline in evaluate_budgets with a clean candidate', async () => {
    const baseline = tmpEventLogWithFindings();
    const candidate = tmpEventLogWithFindings();
    try {
      corruptLog(baseline.path);
      const { results, violated, inconclusive } = await evaluateBudgetsForRun({ source: { path: baseline.path } }, {}, { source: { path: candidate.path } });
      expect(results).toEqual([NO_FAILED_JOBS_PASS, expect.objectContaining({ name: 'parse-incomplete', status: 'inconclusive', detail: expect.stringContaining('baseline 6 lines') })]);
      expect(results[1].detail).not.toContain('candidate');
      expect(violated).toBe(false);
      expect(inconclusive).toBe(true);
    } finally {
      rmSync(baseline.dir, { recursive: true, force: true });
      rmSync(candidate.dir, { recursive: true, force: true });
    }
  });
});

describe('caller mistakes', () => {
  it('report invalid-argument, not an upstream failure, so the caller corrects the call', async () => {
    await expect(resolveOrCreateRun({})).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(compareRuns({ runId: 'a' }, { runId: 'b' }, { normalizePath: ['('] })).rejects.toMatchObject({ code: 'invalid-argument' });
    await expect(compareRuns({ runId: 'a' }, { runId: 'b' }, { ignoreConf: ['('] })).rejects.toMatchObject({ code: 'invalid-argument' });
    // @ts-expect-error deliberately passes a stage quality no pair has
    await expect(evaluateBudgetsForRun({ runId: 'a' }, { stageQualities: ['regression'] })).rejects.toMatchObject({ code: 'invalid-argument' });
  });
});
