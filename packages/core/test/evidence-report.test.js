import { describe, it, expect } from 'vitest';
import { buildEvidenceReport, toFindingsFilter } from '../src/evidence-report.js';
import { makeTypedStage, dataTail } from './fixtures/stage-app-fixtures.js';
import { TRUNCATED_HOST_FRAGMENT, truncatedFailureRun } from './fixtures/truncated-failure-run.js';
import { PER_STAGE_CHECK_TYPES } from '../src/check-coverage.ts';
import { parseThresholdOverrides } from '../src/threshold-overrides.ts';
import { present, firstOfType } from './fixtures/present.js';

/** @typedef {import('../src/types.ts').AppModel} AppModel */
/** @typedef {import('../src/types.ts').SparkAppInfo} SparkAppInfo */
/** @typedef {import('../src/evidence-report.ts').FindingRow} FindingRow */
/** @typedef {import('../src/types.ts').Job} Job */
/** @typedef {import('../src/evidence-report.ts').EvidenceReportJson} EvidenceReportJson */
/** @typedef {AppModel & { app: SparkAppInfo }} FixtureModel */

/**
 * The detector catalog a report embeds.
 * @param {EvidenceReportJson} json
 * @returns {import('../src/detector-catalog.ts').DetectorCatalogEntry[]}
 */
function detectorsOf(json) {
  if (!Array.isArray(json.detectors)) throw new Error('expected a detector catalog');
  return json.detectors;
}

/** @typedef {import('../src/detectors/index.ts').SlowHostMeanTimeEvidence | import('../src/detectors/index.ts').SlowHostDurationShareEvidence} ByHostEvidence */
/** @typedef {Extract<FindingRow, { type: 'slowHost' }> & { evidence: ByHostEvidence }} ByHostRow */

/**
 * A slowHost row that names a host; the multiDim variant names an executor instead.
 * @param {FindingRow} r
 * @returns {r is ByHostRow}
 */
const isByHostRow = (r) => r.type === 'slowHost' && 'host' in r.evidence;

/** @param {FindingRow} r */
const isDataUnavailable = (r) => 'dataUnavailable' in r.evidence && r.evidence.dataUnavailable === true;

/** @returns {FixtureModel} */
function fixture() {
  return {
    app: {
      id: 'application_0000000000000_0001', name: 'nightly-etl',
      startTime: 0, endTime: 5000, sparkVersion: '3.4.0', config: {},
    },
    stages: new Map([
      [1, makeTypedStage({ id: 1, taskDurationP50: 100, taskDurationP95: 600, tailAttribution: dataTail() })],   // skew critical
      [2, makeTypedStage({ id: 2, shuffleReadBytes: 2 * 1024 * 1024 * 1024, fetchWaitTime: 10000 })], // shuffle critical
    ]),
    executors: { added: [], removed: [] },
    sql: new Map(),
    jobs: new Map(),
    runAggregates: null,
    evidenceAvailability: {
      schemaVersion: 1,
      entries: [{ key: 'sqlPlan', state: 'notEmitted', reasonCode: 'noResolvedSqlPlan', summary: 'No resolved SQL plan.' }],
    },
  };
}

describe('buildEvidenceReport', () => {
  it('leaves an undefined finding field out of the evidence instead of printing "undefined"', () => {
    // 64 MB spilled clears no spill-magnitude tier, so the spill finding's spillMagnitude is undefined.
    const fx = fixture();
    fx.stages.set(3, makeTypedStage({ id: 3, memoryBytesSpilled: 64 * 1024 * 1024 }));
    const { markdown, json } = buildEvidenceReport(fx);
    const spill = present(firstOfType(json.findings, 'spill'));
    expect(spill).toBeTruthy();
    expect('spillMagnitude' in spill.evidence).toBe(false);
    expect(markdown).not.toContain('undefined');
  });

  it('returns { markdown, json } with a documented numeric schemaVersion', () => {
    const { markdown, json } = buildEvidenceReport(fixture());
    expect(typeof markdown).toBe('string');
    expect(typeof json.schemaVersion).toBe('number');
    expect(json.schemaVersion).toBe(5);
  });

  it('carries a run summary + findings with the required per-row fields', () => {
    const { json } = buildEvidenceReport(fixture());
    expect(json.summary).toBeTruthy();
    expect(json.summary.app.id).toBe('application_0000000000000_0001');
    expect(Array.isArray(json.findings)).toBe(true);
    expect(json.findings.length).toBeGreaterThan(0);
    for (const row of json.findings) {
      expect(typeof row.id).toBe('string');
      expect(typeof row.type).toBe('string');
      expect(typeof row.tag).toBe('string');
      expect(typeof row.name).toBe('string');
      expect(row).toHaveProperty('impactBand');
      expect(row).toHaveProperty('recommendation');
      expect(row).toHaveProperty('evidence');
      expect(typeof row.detectorVersion).toBe('number');
    }
  });

  it('surfaces confidence/validation when the detector emits them', () => {
    const fx = fixture();
    // A low-confidence spill finding carries confidence + validationRequired.
    fx.stages.set(3, makeTypedStage({ id: 3, memoryBytesSpilled: 100 * 1024 * 1024 }));
    const { json } = buildEvidenceReport(fx);
    const spill = present(firstOfType(json.findings, 'spill'));
    expect(spill.confidence).toBeTruthy();
    expect(spill.validationRequired).toBeTruthy();
  });

  // A shuffle-reading spill is fixed by smaller partitions or more memory: two options, not one change.
  it('lists a spill finding\'s alternative fixes as options in the Markdown config patch section', () => {
    const fx = fixture();
    fx.stages.set(3, makeTypedStage({ id: 3, memoryBytesSpilled: 4 * 1024 ** 3, diskBytesSpilled: 2 * 1024 ** 3, shuffleReadBytes: 8 * 1024 ** 3 }));
    const { json, markdown } = buildEvidenceReport(fx, { configPatchPlatform: 'spark-submit' });
    const choice = present(json.configPatch.alternatives.find((c) => c.findingType === 'spill'));
    expect(choice.options).toHaveLength(2);
    expect(choice.options[0].properties).toEqual([]);
    expect(choice.options[0].codeChanges).toHaveLength(1);
    expect(choice.options[1]).toEqual({ properties: [{ key: 'spark.executor.memory', value: null, direction: 'increase' }], codeChanges: [] });
    expect(json.configPatch.properties.map((p) => p.key)).not.toContain('spark.executor.memory');
    expect(choice.stageId).toBe(3);
    expect(markdown).toContain('- spill on stage 3 offers alternatives, left out of the patch. Apply one:');
    expect(markdown).toContain('  1. change the job: ');
    expect(markdown).toContain('  2. raise spark.executor.memory (no value computed)');
  });

  it('marks a worker-sized alternative option with the Glue reason in the Markdown section', () => {
    const fx = fixture();
    fx.stages.set(3, makeTypedStage({ id: 3, memoryBytesSpilled: 4 * 1024 ** 3, diskBytesSpilled: 2 * 1024 ** 3, shuffleReadBytes: 8 * 1024 ** 3 }));
    const { json, markdown } = buildEvidenceReport(fx, { configPatchPlatform: 'glue' });
    expect(json.configPatch.rendered?.skippedInAlternatives).toContainEqual({ key: 'spark.executor.memory', reason: 'Glue sets it from the worker type and worker count' });
    expect(markdown).toContain('  2. raise spark.executor.memory (no value computed; Glue sets it from the worker type and worker count)');
  });

  it('excludes planNodeIds from the evidence dump: view-layer graph ids, not human-readable, unlike stageIds', () => {
    const readNode = {
      id: 'node-1', name: 'Scan parquet', detail: '', children: [],
      metrics: [
        { name: 'number of files read', value: 150, metricType: 'sum' },
        { name: 'size of files read', value: 150 * 1024 * 1024, metricType: 'sum' },
      ],
    };
    const planTree = { name: 'Project', detail: '', metrics: [], children: [readNode] };
    const fx = fixture();
    fx.sql = new Map([[1, {
      id: 1, description: '', startTime: 0, endTime: 100, stageIds: [], planTree,
    }]]);

    const { json, markdown } = buildEvidenceReport(fx);
    const row = present(firstOfType(json.findings, 'smallFiles'));

    expect(row).toBeTruthy();
    expect(row.evidence).not.toHaveProperty('planNodeIds');
    // stageIds (plural, non-core) is real evidence and must still come through.
    expect(row.evidence).toHaveProperty('stageIds');
    expect(markdown).not.toContain('planNodeIds');
  });

  it('publishes only the type\'s declared evidence fields: stageShape\'s estimator-only totalCores stays out', () => {
    const fx = fixture();
    // Only the executor core count is read.
    fx.app.resources = /** @type {import('../src/types.ts').AppResources} */ ({ executor: { cores: 4 } });
    const executorStats = /** @type {import('../src/types.ts').Stage['executorStats']} */ (Array.from({ length: 4 }, (_, i) => ({
      executorId: `e${i}`, taskCount: 1, totalDuration: 1000, inputBytes: 0, shuffleReadBytes: 0, shuffleWriteBytes: 0,
    })));
    fx.stages.set(3, makeTypedStage({ id: 3, taskCount: 2, executorStats, submittedAt: 0, completedAt: 4000 }));
    const row = present(buildEvidenceReport(fx).json.findings.find((r) => r.type === 'stageShape' && r.evidence.rule === 'lowParallelism'));
    expect(row).toBeTruthy();
    expect(row.evidence).toEqual({ rule: 'lowParallelism' });
  });

  it('carries a text-valued finding\'s value in valueText, keeping value numeric-or-null', () => {
    const fx = fixture();
    fx.stages.set(3, makeTypedStage({ id: 3, stageFailureReason: 'FetchFailed: lost executor' }));
    const { json, markdown } = buildEvidenceReport(fx);
    const row = present(firstOfType(json.findings, 'stageFailed'));
    expect(row.value).toBeNull();
    expect(row.valueText).toBe('FetchFailed: lost executor');
    expect(row.evidence).not.toHaveProperty('valueText');
    expect(markdown).toContain('- stageFailureReason: FetchFailed: lost executor');
    // A numeric finding carries no valueText key at all.
    expect(json.findings.find((r) => r.type === 'skew')).not.toHaveProperty('valueText');
  });

  it('includes the EvidenceAvailability ledger from the appModel', () => {
    const { json } = buildEvidenceReport(fixture());
    expect(json.evidenceAvailability).toEqual(fixture().evidenceAvailability);
  });

  it('embeds the detector catalog so thresholds/versions travel with the report', () => {
    const { json } = buildEvidenceReport(fixture());
    expect(Array.isArray(json.detectors)).toBe(true);
    expect(detectorsOf(json).length).toBeGreaterThan(0);
    for (const d of detectorsOf(json)) {
      expect(typeof d.type).toBe('string');
      expect(typeof d.version).toBe('number');
      expect(typeof d.scope).toBe('string');
      expect(d).toHaveProperty('thresholds');
      expect(d).toHaveProperty('docAnchor');
    }
  });

  it('never leaks raw task records (deep-walk, not just known key names)', () => {
    const { json } = buildEvidenceReport(fixture());
    // A per-task array could serialize under any key, so scan every array for
    // task-shaped objects rather than trusting literal key names.
    const isTaskShaped = (/** @type {unknown} */ o) =>
      o !== null && typeof o === 'object' &&
      ['taskId', 'attemptId', 'launchTime'].some((k) => k in o);
    const walk = (/** @type {unknown} */ node) => {
      if (Array.isArray(node)) {
        expect(node.some(isTaskShaped), 'report must not embed task-shaped records').toBe(false);
        node.forEach(walk);
      } else if (node && typeof node === 'object') {
        Object.values(node).forEach(walk);
      }
    };
    walk(json);
  });

  it('is byte-stable and key-order-stable, raw and redacted', () => {
    // Self-compare guards randomness/timestamps; pinning key order guards an
    // accidental reordering both self-compares would miss.
    const raw = buildEvidenceReport(fixture()).json;
    expect(JSON.stringify(raw)).toBe(JSON.stringify(buildEvidenceReport(fixture()).json));
    expect(Object.keys(raw)).toEqual([
      'schemaVersion', 'summary', 'verdict', 'evidenceAvailability', 'detectors', 'findings', 'writeTargets',
      'recommendations', 'configPatch', 'cleanChecks', 'notRunChecks',
    ]);
    // Core construction order (optional confidence/validation/docAnchor trail it).
    expect(Object.keys(raw.findings[0]).slice(0, 12)).toEqual([
      'id', 'key', 'type', 'name', 'tag', 'impactBand', 'stageId', 'metric', 'value',
      'recommendation', 'detectorVersion', 'evidence',
    ]);
    // actionLabel is always present (unlike confidence/validationRequired/docAnchor/
    // impactEstimate, which only appear when the detector emitted them).
    expect(Object.keys(raw.findings[0])).toContain('actionLabel');
    const red = buildEvidenceReport(fixture(), { redact: true }).json;
    expect(JSON.stringify(red)).toBe(JSON.stringify(buildEvidenceReport(fixture(), { redact: true }).json));
    expect(Object.keys(red)).toEqual(Object.keys(raw));
  });

  it('markdown contains every finding name', () => {
    const { markdown, json } = buildEvidenceReport(fixture());
    for (const row of json.findings) {
      expect(markdown).toContain(row.name);
    }
  });

  it('markdown carries the AC3 field set: detector version, evidence, thresholds', () => {
    const fx = fixture();
    // gc findings carry evidence.direction; ensure it reaches the Markdown.
    const { markdown } = buildEvidenceReport(fx);
    expect(markdown).toContain('detector version: 1');
    expect(markdown).toMatch(/- evidence:\n {2}- direction: low/);
    expect(markdown).toContain('## Detectors');
    expect(markdown).toContain('skew (v1, stage), thresholds:');
  });

  it('with { redact:true } routes output through redactReport', () => {
    const { markdown, json } = buildEvidenceReport(fixture(), { redact: true });
    expect(json.summary.app.id).toBe('app-1');
    expect(JSON.stringify(json)).not.toContain('application_0000000000000_0001');
    expect(markdown).not.toContain('application_0000000000000_0001');
  });

  it('surfaces impactEstimate as a first-class FindingRow column, not buried in evidence', () => {
    const { json } = buildEvidenceReport(fixture());
    const findingWithEstimate = present(json.findings.find((f) => f.impactEstimate != null));
    expect(findingWithEstimate).toBeDefined();
    expect(findingWithEstimate.impactEstimate).toHaveProperty('basis');
    expect(findingWithEstimate.impactEstimate).toHaveProperty('estimateMethod');
    // wallClock is null for 'resourceOnly'/'informational' findings, {low, high} otherwise
    const { wallClock } = present(findingWithEstimate.impactEstimate);
    if (wallClock !== null) {
      expect(typeof wallClock.low).toBe('number');
      expect(typeof wallClock.high).toBe('number');
    }
    // and NOT duplicated into the evidence catch-all bag
    expect(findingWithEstimate.evidence).not.toHaveProperty('impactEstimate');
  });

  it('markdown carries impactEstimate, not just the JSON output', () => {
    const { markdown, json } = buildEvidenceReport(fixture());
    const withEstimate = json.findings.filter((f) => f.impactEstimate != null);
    expect(withEstimate.length).toBeGreaterThan(0);
    // Only findings with a figure the dashboard would show (impactEstimateFigure) print an
    // `- impact:` line; an informational or zero estimate prints none.
    const renderable = withEstimate.filter((f) => f.impact != null);
    expect(renderable.length).toBeGreaterThan(0);
    for (const f of renderable) {
      expect(markdown).toContain(`- impact: ${f.impact}${f.impactMeaning ? ` ${f.impactMeaning}` : ''} (estimateMethod: ${present(f.impactEstimate).estimateMethod})`);
    }
    const impactLines = markdown.split('\n').filter((l) => l.startsWith('- impact:'));
    expect(impactLines.length).toBe(renderable.length);
    // Time figures read as the dashboard prints them: no "Estimated" prefix.
    expect(impactLines.some((l) => /of run time/.test(l))).toBe(true);
    expect(markdown).not.toMatch(/\bEstimated\b|Est\. /);
  });

  // A failure reason can carry a host the verdict's quote would cut mid-name; redaction replaces
  // the whole reason, so no fragment survives.
  it('with { redact:true } replaces the failure reason, leaving no fragment of a host it cuts', () => {
    const { markdown, json } = buildEvidenceReport(truncatedFailureRun(), { redact: true });
    expect(json.summary.outcome.failureReason).toBe('[redacted]');
    expect(JSON.stringify(json)).not.toContain(TRUNCATED_HOST_FRAGMENT);
    expect(markdown).not.toContain(TRUNCATED_HOST_FRAGMENT);
    // Unredacted, the quote does cut the host, so the case above is really exercised.
    expect(buildEvidenceReport(truncatedFailureRun()).json.summary.outcome.failureReason).toContain(TRUNCATED_HOST_FRAGMENT);
  });

  it('with { redact:true } removes host names nested in evidence + free text', () => {
    const badHost = 'ip-10-1-2-3.ec2.internal';
    // 3 fast hosts + 1 slow host (ratio 3) => a slowHost finding. Durations must
    // clear the detector's 1s absolute-magnitude floor or they'd be suppressed.
    const hostStats = [
      { host: 'ip-10-9-9-1.ec2.internal', taskCount: 20, totalDuration: 200000 },
      { host: 'ip-10-9-9-2.ec2.internal', taskCount: 20, totalDuration: 200000 },
      { host: 'ip-10-9-9-3.ec2.internal', taskCount: 20, totalDuration: 200000 },
      { host: badHost, taskCount: 20, totalDuration: 600000 },
    ];
    const fx = fixture();
    fx.stages.set(9, makeTypedStage({ id: 9, taskCount: 80, hostStats }));

    const raw = buildEvidenceReport(fx).json;
    const slowRaw = raw.findings.find((r) => isByHostRow(r) && r.evidence.host === badHost);
    expect(slowRaw, 'fixture must emit a slowHost with the host in evidence.host').toBeTruthy();

    const { markdown, json } = buildEvidenceReport(fx, { redact: true });
    const serialized = JSON.stringify(json);
    expect(serialized).not.toContain(badHost);
    expect(markdown).not.toContain(badHost);
    const slow = present(json.findings.filter(isByHostRow).find((r) => r.stageId === 9));
    expect(slow.evidence.host).toMatch(/host-\d+$/);
    expect(slow.recommendation).not.toContain(badHost);
  });

  describe('log-controlled text in the Markdown', () => {
    // Prints as a second H1, a live link and an HTML tag when inserted as written.
    const HOSTILE = 'etl\n# Second title\n[click](https://evil.example/x) <img src=x onerror=alert(1)>';
    const lineStarts = (/** @type {string} */ markdown) => markdown.split('\n');

    it('keeps an app name on one line and cannot open a heading, a link or a tag', () => {
      const fx = fixture();
      fx.app.name = HOSTILE;
      const { markdown } = buildEvidenceReport(fx);
      expect(lineStarts(markdown).filter((line) => line.startsWith('# '))).toEqual(['# Spark run evidence report']);
      expect(markdown).toContain('- Application: etl # Second title \\[click\\](https://evil.example/x) \\<img src=x onerror=alert(1)\\> (');
      expect(markdown).not.toMatch(/(?<!\\)</);
      expect(markdown).not.toMatch(/(?<!\\)\[click\]/);
    });

    it('escapes the Spark version too', () => {
      const fx = fixture();
      fx.app.sparkVersion = '[v](https://evil.example)';
      expect(buildEvidenceReport(fx).markdown).toContain('- Spark version: \\[v\\](https://evil.example)');
    });

    it('escapes a failure message, which a log from another team controls', () => {
      const fx = fixture();
      fx.stages.set(7, makeTypedStage({
        id: 7, taskCount: 100, failedTasks: 30,
        failureReasons: [{ reason: 'ExceptionFailure', count: 30 }],
        failureGroups: [{
          reason: 'ExceptionFailure', className: 'java.lang.IllegalStateException', count: 30, lossReason: null,
          message: 'bad\n# Third title\n[open](https://evil.example)', stackExcerpt: null,
        }],
      }));
      const { markdown } = buildEvidenceReport(fx);
      expect(lineStarts(markdown).filter((line) => line.startsWith('# '))).toEqual(['# Spark run evidence report']);
      expect(markdown).not.toMatch(/(?<!\\)\[open\]/);
    });

    it('escapes the app name in the redacted Markdown path too, where it is replaced by the id pseudonym', () => {
      const fx = fixture();
      fx.app.name = HOSTILE;
      const { markdown } = buildEvidenceReport(fx, { redact: true });
      expect(markdown).not.toContain('evil.example');
      expect(markdown).toContain('- Application: app-1 (app-1)');
    });
  });

  describe('failures finding', () => {
    const failingFixture = () => {
      const fx = fixture();
      fx.stages.set(7, makeTypedStage({
        id: 7, taskCount: 100, failedTasks: 30,
        failureReasons: [{ reason: 'ExceptionFailure', count: 30 }],
        failureGroups: [{
          reason: 'ExceptionFailure', className: 'java.lang.NumberFormatException', count: 30, lossReason: null,
          message: 'For input string: "4111-1111"',
          stackExcerpt: 'java.lang.NumberFormatException: For input string: "4111-1111"\n\tat com.example.Parse.row(Parse.scala:3)',
        }],
      }));
      return fx;
    };

    it('renders each distinct error with its stack excerpt as a code block', () => {
      const { markdown } = buildEvidenceReport(failingFixture());
      expect(markdown).toContain('(dominant error: java.lang.NumberFormatException)');
      expect(markdown).toContain('    - 30 task(s): java.lang.NumberFormatException: For input string: "4111-1111"');
      expect(markdown).toContain('          \tat com.example.Parse.row(Parse.scala:3)');
    });

    it('with { redact:true } leaves no exception message in the JSON or the Markdown', () => {
      const { markdown, json } = buildEvidenceReport(failingFixture(), { redact: true });
      expect(JSON.stringify(json)).not.toContain('4111-1111');
      expect(markdown).not.toContain('4111-1111');
      expect(markdown).toContain('30 task(s): java.lang.NumberFormatException: [redacted]');
    });
  });

  describe('actionLabel', () => {
    it('gives every finding row a non-empty actionLabel', () => {
      const { json } = buildEvidenceReport(fixture());
      expect(json.findings.length).toBeGreaterThan(0);
      for (const row of json.findings) {
        expect(typeof row.actionLabel).toBe('string');
        expect(row.actionLabel.length).toBeGreaterThan(0);
      }
      const skew = present(firstOfType(json.findings, 'skew'));
      expect(skew.actionLabel).toBe('Fix task skew');
    });

    it('gives every remediation entry a surface and lists them on the finding\'s markdown', () => {
      const { markdown, json } = buildEvidenceReport(fixture());
      const fixes = json.findings.filter((row) => row.remediation.length > 0);
      expect(fixes.length).toBeGreaterThan(0);
      for (const row of fixes) {
        for (const entry of row.remediation) expect(['config', 'infra', 'data', 'code']).toContain(entry.surface);
      }
      expect(markdown).toMatch(/^- fix applies to: (config|infra|data|code)(, (config|infra|data|code))*$/m);    });

    it('markdown prints an action line for every finding', () => {
      const { markdown, json } = buildEvidenceReport(fixture());
      for (const row of json.findings) {
        expect(markdown).toContain(`- action: ${row.actionLabel}`);
      }
    });
  });

  // Adds a stageShape/lowParallelism stage (resource kind) and a non-empty
  // app.config (configAudit, count kind) to fixture()'s time-kind findings, so
  // one fixture exercises all three RecommendationRow kinds.
  function fixtureWithVariety() {
    const fx = fixture();
    fx.app.config = { 'spark.executor.memory': '4g' };
    fx.stages.set(3, makeTypedStage({
      id: 3, taskCount: 1, executorStats: /** @type {import('../src/types.ts').Stage['executorStats']} */ ([{}, {}, {}]),
      taskDurationP50: 100, taskDurationP95: 100, taskDurationMax: 100,
    }));
    return fx;
  }

  describe('recommendations', () => {
    it('is an additive top-level array', () => {
      const { json } = buildEvidenceReport(fixture());
      expect(json.schemaVersion).toBe(5);
      expect(Array.isArray(json.recommendations)).toBe(true);
      expect(json.recommendations.length).toBeGreaterThan(0);
    });

    it('covers time/resource/count kinds with their documented per-kind fields', () => {
      const { json } = buildEvidenceReport(fixtureWithVariety());
      const byType = Object.fromEntries(json.recommendations.map((r) => [r.type, r]));

      const time = byType.tinyTask;
      expect(time).toBeTruthy();
      expect(time.kind).toBe('time');
      expect(typeof time.stageCount).toBe('number');
      expect(typeof time.recoverableMsHigh).toBe('number');
      expect(typeof time.impact).toBe('string');
      expect(time.unit).toBeUndefined();
      expect(time.byImpactBand).toBeUndefined();

      const resource = byType.stageShape;
      expect(resource).toBeTruthy();
      expect(resource.kind).toBe('resource');
      expect(resource.unit).toBe('coreMs');
      expect(typeof resource.total).toBe('number');
      expect(typeof resource.impact).toBe('string');
      expect(resource.recoverableMsHigh).toBeUndefined();
      expect(resource.byImpactBand).toBeUndefined();

      const count = byType.configAudit;
      expect(count).toBeTruthy();
      expect(count.kind).toBe('count');
      expect(count.impact).toBeNull();
      expect(count.byImpactBand).toEqual({ info: 1 });
      expect(count.unit).toBeUndefined();
      expect(count.recoverableMsHigh).toBeUndefined();

      for (const r of json.recommendations) {
        expect(typeof r.type).toBe('string');
        expect(typeof r.tag).toBe('string');
        expect(typeof r.actionLabel).toBe('string');
        expect(typeof r.findingCount).toBe('number');
        expect(Array.isArray(r.findingIds)).toBe(true);
        expect(r.findingIds.every((id) => typeof id === 'string')).toBe(true);
      }
    });

    it('orders every time-kind row ahead of resource/count rows, time rows by recoverableMsHigh descending', () => {
      const { json } = buildEvidenceReport(fixtureWithVariety());
      const kinds = json.recommendations.map((r) => r.kind);
      const firstNonTimeIdx = kinds.findIndex((k) => k !== 'time');
      expect(firstNonTimeIdx).toBeGreaterThan(0);
      expect(kinds.slice(0, firstNonTimeIdx).every((k) => k === 'time')).toBe(true);
      const timeRows = json.recommendations.filter((r) => r.kind === 'time');
      for (let i = 1; i < timeRows.length; i++) {
        expect(timeRows[i - 1].recoverableMsHigh).toBeGreaterThanOrEqual(present(timeRows[i].recoverableMsHigh));
      }
    });

    it('excludes incompleteRun and the memoryBand/dataUnavailable memoryUtilization variant, matching FixTheseFirst', () => {
      const { json } = buildEvidenceReport(fixture());
      expect(json.recommendations.some((r) => r.type === 'incompleteRun')).toBe(false);
      expect(json.recommendations.some((r) => r.type === 'memoryUtilization')).toBe(false);
      // The finding itself still shows up in the full `findings` list; it's
      // only excluded from the ranked recommendation rollup.
      expect(json.findings.some((f) => f.type === 'memoryUtilization')).toBe(true);
    });

    it('picks actionLabel/findingIds from the group\'s representative (best-ranked) member', () => {
      const { json } = buildEvidenceReport(fixture());
      const skewRow = present(json.recommendations.find((r) => r.type === 'skew'));
      expect(skewRow.actionLabel).toBe('Fix task skew');
      expect(skewRow.findingIds).toHaveLength(1);
    });

    it('markdown lists a "Fix these first" section before Findings', () => {
      const { markdown, json } = buildEvidenceReport(fixture());
      expect(markdown).toContain(`## Fix these first (${json.recommendations.length})`);
      expect(markdown.indexOf('## Fix these first')).toBeLessThan(markdown.indexOf('## Findings'));
      json.recommendations.forEach((r, i) => {
        expect(markdown).toContain(`${i + 1}. [${r.tag}] ${r.actionLabel}`);
      });
    });
  });

  describe('cleanChecks', () => {
    it('lists detector types with zero findings this run, deduped, with a threshold summary', () => {
      const { json } = buildEvidenceReport(fixture());
      expect(Array.isArray(json.cleanChecks)).toBe(true);
      const types = json.cleanChecks.map((c) => c.type);
      expect(new Set(types).size).toBe(types.length); // configAudit's 4 DETECTORS entries collapse to one
      expect(types).toContain('spill'); // never fired in this fixture
      expect(types).not.toContain('skew'); // fired
      for (const entry of json.cleanChecks) {
        expect(typeof entry.tag).toBe('string');
        expect(typeof entry.thresholdSummary).toBe('string');
      }
    });

    it('lists utilization but not the coreLocality reference widget when they have zero findings', () => {
      const { json } = buildEvidenceReport(fixture());
      const types = json.cleanChecks.map((c) => c.type);
      expect(types).toContain('utilization');
      expect(types).not.toContain('coreLocality');
    });

    it('moves every per-stage check to notRunChecks when no stage finished', () => {
      const fx = fixture();
      fx.stages = new Map([[1, makeTypedStage({ id: 1, completedAt: undefined })]]);
      const { json, markdown } = buildEvidenceReport(fx);
      const notRun = json.notRunChecks.map((c) => c.type);
      // A per-stage type either fired on the unfinished stage or could not run; none passed.
      for (const type of ['skew', 'spill', 'stageFailed', 'straggler']) expect(notRun).toContain(type);
      const clean = json.cleanChecks.map((c) => c.type);
      for (const type of PER_STAGE_CHECK_TYPES) expect(clean).not.toContain(type);
      expect(present(json.notRunChecks.find((c) => c.type === 'skew')).reason).toMatch(/No stage in this log recorded an end/);
      expect(json.summary.clean).toBe(false);
      expect(markdown).toContain(`## Not checked on this log (${json.notRunChecks.length})`);
      expect(markdown).toContain('- [SKEW] skew: No stage in this log recorded an end');
      expect(markdown.indexOf('## Not checked on this log')).toBeLessThan(markdown.indexOf('## Clean checks'));
    });

    it('moves the run-span checks to notRunChecks on a log with no end-of-run record', () => {
      const fx = fixture();
      fx.app = { ...fx.app, endTime: null };
      const { json } = buildEvidenceReport(fx);
      const notRun = new Map(json.notRunChecks.map((c) => [c.type, c.reason]));
      for (const type of ['utilization', 'autoscalingChurn']) {
        expect(notRun.get(type)).toMatch(/no end-of-run record/);
      }
      expect(json.cleanChecks.map((c) => c.type)).not.toContain('utilization');
    });

    it('counts only actionable findings in the actionable summary fields', () => {
      const fx = fixture();
      fx.app = { ...fx.app, endTime: null };
      const { json, markdown } = buildEvidenceReport(fx);
      const s = json.summary;
      expect(json.findings.some((f) => f.type === 'incompleteRun')).toBe(true);
      expect(s.actionableFindingCount).toBe(json.findings.filter((f) => f.type !== 'incompleteRun' && !isDataUnavailable(f) && f.impactBand !== 'info').length);
      expect(s.actionableFindingCount).toBeLessThan(s.findingCount);
      expect(s.actionableImpactBandCounts.info).toBe(0);
      const sum = s.actionableImpactBandCounts.critical + s.actionableImpactBandCounts.warning;
      expect(sum).toBe(s.actionableFindingCount);
      expect(markdown).toContain(`- Findings to act on: ${s.actionableFindingCount} (critical ${s.actionableImpactBandCounts.critical}, warning ${s.actionableImpactBandCounts.warning})`);
    });

    it('reports the run outcome in the summary and as a Markdown header line', () => {
      const fx = fixture();
      fx.jobs = new Map([
        [0, /** @type {Job} */ ({ id: 0, result: 'JobSucceeded', succeeded: true, stageIds: [1] })],
        [1, /** @type {Job} */ ({ id: 1, result: 'JobSucceeded', succeeded: true, stageIds: [2] })],
      ]);
      const { json, markdown } = buildEvidenceReport(fx);
      expect(json.summary.outcome).toEqual({ failedJobs: 0, totalJobs: 2, failureReason: null, failureReasonStageId: null });
      expect(markdown).toContain('- Outcome: All 2 jobs succeeded.');
      // No ended job, no outcome line.
      expect(buildEvidenceReport(fixture()).markdown).not.toContain('- Outcome:');
    });

    it('gives no failure stage when a failed stage attempt was retried and every job succeeded', () => {
      const fx = fixture();
      fx.stages.set(2, makeTypedStage({ id: 2, stageFailureReason: 'FetchFailed: lost executor' }));
      fx.jobs = new Map([[0, /** @type {Job} */ ({ id: 0, result: 'JobSucceeded', succeeded: true, stageIds: [1, 2] })]]);
      const { json } = buildEvidenceReport(fx);
      expect(json.findings.some((f) => f.type === 'stageFailed')).toBe(true);
      expect(json.summary.outcome).toEqual({ failedJobs: 0, totalJobs: 1, failureReason: null, failureReasonStageId: null });
    });

    it('carries the run-shape figures and prints each with what it measures', () => {
      const { json, markdown } = buildEvidenceReport(fixture());
      const shape = json.summary.runShape;
      expect(Object.keys(shape)).toEqual(['wallClockMs', 'efficiencyPct', 'unusedCoreTimePct', 'efficiencyFlag', 'unusedCoreTimeFlag', 'etlPhasesMs', 'peakBusyCores']);
      expect(shape.wallClockMs).toBe(5000);
      expect(typeof shape.efficiencyPct).toBe('number');
      expect(typeof shape.peakBusyCores).toBe('number');
      expect(markdown).toContain(`- Efficiency: ${shape.efficiencyPct}% (share of the run with a stage running)`);
      expect(markdown).toMatch(/- Peak busy cores: \d/);
      // No stage recorded an end: Efficiency is not measured, as the Scorecard says.
      const unfinished = fixture();
      unfinished.stages = new Map([[1, makeTypedStage({ id: 1, completedAt: undefined })]]);
      expect(buildEvidenceReport(unfinished).json.summary.runShape.efficiencyPct).toBeNull();
    });

    it('carries the run verdict and opens the Markdown with it', () => {
      const { json, markdown } = buildEvidenceReport(fixture());
      const { verdict } = json;
      expect(verdict.title).toMatch(/Start with Stage \d$/);
      expect(verdict.steps.length).toBeGreaterThan(0);
      const [step] = verdict.steps;
      expect(Object.keys(step)).toEqual([
        'key', 'stageId', 'type', 'tag', 'leadFindingId', 'actionLabel', 'recommendation', 'impact', 'impactMeaning', 'relatedTypes', 'text',
      ]);
      expect(verdict.copyText).toContain(`1. ${step.text}`);
      expect(markdown).toContain(`## Verdict\n\n${verdict.title}`);
      expect(markdown).toContain(`1. [${step.tag}] ${step.text}`);
      expect(markdown.indexOf('## Verdict')).toBeLessThan(markdown.indexOf('## Findings'));
    });

    it('markdown lists clean checks after the Detectors section', () => {
      const { markdown, json } = buildEvidenceReport(fixture());
      expect(markdown).toContain(`## Clean checks (${json.cleanChecks.length})`);
      expect(markdown.indexOf('## Detectors')).toBeLessThan(markdown.indexOf('## Clean checks'));
      for (const entry of json.cleanChecks) {
        expect(markdown).toContain(`- [${entry.tag}] ${entry.type}: ${entry.thresholdSummary}`);
      }
    });
  });

  describe('findingsFilter', () => {
    // fixtureWithVariety() findings: shuffle (critical, stage 2), skew
    // (critical, stage 1), tinyTask×2 (critical, stages 1+2), configAudit
    // (info, no stage), gc×3 (info, stages 1/2/3), memoryUtilization (info,
    // no stage), stageShape (info, stage 3). 10 total, 4 critical / 6 info.
    it('is a no-op when omitted: unaffected callers see the full findings array', () => {
      const filtered = buildEvidenceReport(fixtureWithVariety()).json;
      const unfiltered = buildEvidenceReport(fixtureWithVariety(), {}).json;
      expect(filtered.findings).toEqual(unfiltered.findings);
      expect(filtered.findings.length).toBe(10);
    });

    it('narrows findings by impactBand alone, leaving recommendations/cleanChecks/summary counts full', () => {
      const full = buildEvidenceReport(fixtureWithVariety()).json;
      const { json } = buildEvidenceReport(fixtureWithVariety(), { findingsFilter: { impactBand: ['critical'] } });
      expect(json.findings.length).toBe(4);
      expect(json.findings.every((f) => f.impactBand === 'critical')).toBe(true);
      expect(json.recommendations).toEqual(full.recommendations);
      expect(json.cleanChecks).toEqual(full.cleanChecks);
      expect(json.summary.findingCount).toBe(full.summary.findingCount);
      expect(json.summary.impactBandCounts).toEqual(full.summary.impactBandCounts);
    });

    it('narrows findings by type alone', () => {
      const { json } = buildEvidenceReport(fixtureWithVariety(), { findingsFilter: { type: ['skew'] } });
      expect(json.findings).toHaveLength(1);
      expect(json.findings[0].type).toBe('skew');
    });

    it('narrows findings by stageId alone, dropping stageId: null rows', () => {
      const { json } = buildEvidenceReport(fixtureWithVariety(), { findingsFilter: { stageId: 1 } });
      expect(json.findings.length).toBeGreaterThan(0);
      expect(json.findings.every((f) => f.stageId === 1)).toBe(true);
    });

    it('keeps a SQL finding on exactly the filtered stage, and drops one spanning several stages', () => {
      const withSql = (/** @type {number[]} */ stageIds) => {
        const readNode = {
          id: 'node-1', name: 'Scan parquet', detail: '', children: [], stageIds,
          metrics: [
            { name: 'number of files read', value: 150, metricType: 'sum' },
            { name: 'size of files read', value: 150 * 1024 * 1024, metricType: 'sum' },
          ],
        };
        const fx = fixture();
        fx.sql = new Map([[1, {
          id: 1, description: '', startTime: 0, endTime: 100, stageIds: [],
          planTree: { name: 'Project', detail: '', metrics: [], children: [readNode] },
        }]]);
        return fx;
      };
      const smallFilesAt = (/** @type {number[]} */ stageIds, /** @type {number} */ stageId) => buildEvidenceReport(withSql(stageIds), { findingsFilter: { stageId } })
        .json.findings.some((r) => r.type === 'smallFiles');
      expect(smallFilesAt([2], 2)).toBe(true);
      expect(smallFilesAt([2], 1)).toBe(false);
      expect(smallFilesAt([1, 2], 2)).toBe(false);
    });

    it('combines all three dimensions (AND, not OR)', () => {
      const { json } = buildEvidenceReport(fixtureWithVariety(), {
        findingsFilter: { impactBand: ['critical'], stageId: 1 },
      });
      expect(json.findings.length).toBe(2);
      for (const f of json.findings) {
        expect(f.impactBand).toBe('critical');
        expect(f.stageId).toBe(1);
      }
    });

    it('an empty impactBand/type array is unconstrained, same as omitted', () => {
      const full = buildEvidenceReport(fixtureWithVariety()).json;
      const { json } = buildEvidenceReport(fixtureWithVariety(), { findingsFilter: { impactBand: [], type: [] } });
      expect(json.findings).toEqual(full.findings);
    });

    it('renders the filtered count in Markdown\'s Findings section while recommendations/cleanChecks headers stay full', () => {
      const full = buildEvidenceReport(fixtureWithVariety());
      const { markdown, json } = buildEvidenceReport(fixtureWithVariety(), { findingsFilter: { type: ['skew'] } });
      expect(markdown).toContain('## Findings (1)');
      expect(markdown).toContain(`## Fix these first (${full.json.recommendations.length})`);
      expect(markdown).toContain(`## Clean checks (${full.json.cleanChecks.length})`);
      expect(json.findings).toHaveLength(1);
    });

    it('produces no matches (empty findings array) rather than throwing when nothing matches', () => {
      const { json } = buildEvidenceReport(fixtureWithVariety(), { findingsFilter: { type: ['not-a-real-type'] } });
      expect(json.findings).toEqual([]);
    });
  });
});

describe('buildEvidenceReport: tuned thresholds', () => {
  const thresholds = parseThresholdOverrides({ skew: { ratioWarn: 2 }, shuffle: { minBytes: 4 * 1024 * 1024 * 1024 } });

  it('adds no tuning key anywhere on a default run', () => {
    const fx = fixture();
    const { json, markdown } = buildEvidenceReport(fx);
    expect(JSON.stringify(json)).not.toContain('tunedThresholds');
    expect(markdown).not.toContain('uned thresholds');
  });

  it('labels the tuned finding, the tuned clean check, the catalog row and the summary', () => {
    const { json } = buildEvidenceReport(fixture(), { thresholds });
    const skew = present(firstOfType(json.findings, 'skew'));
    expect(skew.tunedThresholds).toEqual({ ratioWarn: { value: 2, default: 3 } });
    expect(skew.validationRequired).toContain('estimate is unvalidated');
    // 2 GiB shuffled, under the tuned 4 GiB floor: shuffle becomes a clean check measured against it.
    expect(json.findings.some((f) => f.type === 'shuffle')).toBe(false);
    expect(present(json.cleanChecks.find((c) => c.type === 'shuffle')).tunedThresholds)
      .toEqual({ minBytes: { value: 4 * 1024 * 1024 * 1024, default: 50 * 1024 * 1024 } });
    expect(present(json.cleanChecks.find((c) => c.type === 'spill')).tunedThresholds).toBeUndefined();
    expect(present(present(detectorsOf(json).find((d) => d.type === 'skew')).thresholds).ratioWarn).toBe(2);
    expect(Object.keys(present(json.summary.tunedThresholds))).toEqual(['skew', 'shuffle']);
    for (const f of json.findings.filter((f) => f.type !== 'skew')) expect(f.tunedThresholds, f.type).toBeUndefined();
  });

  it('labels a clean check with its suppressor\'s tuned thresholds', () => {
    const { json } = buildEvidenceReport(fixture(), { thresholds: parseThresholdOverrides({ slowHost: { minHosts: 4 } }) });
    const checks = [...json.cleanChecks, ...json.notRunChecks];
    expect(present(checks.find((c) => c.type === 'stageSlowness')).tunedThresholds).toEqual({ 'slowHost.minHosts': { value: 4, default: 3 } });
    expect(present(checks.find((c) => c.type === 'spill')).tunedThresholds).toBeUndefined();
  });

  it('keeps default and tuned reports of one appModel apart, redacted or not', () => {
    const fx = fixture();
    expect(buildEvidenceReport(fx).json.findings.some((f) => f.type === 'shuffle')).toBe(true);
    expect(buildEvidenceReport(fx, { thresholds }).json.findings.some((f) => f.type === 'shuffle')).toBe(false);
    expect(buildEvidenceReport(fx, { redact: true }).json.summary.tunedThresholds).toBeUndefined();
    expect(buildEvidenceReport(fx, { redact: true, thresholds }).json.summary.tunedThresholds?.skew).toBeTruthy();
    expect(buildEvidenceReport(fx).json.summary.tunedThresholds).toBeUndefined();
  });

  it('marks tuning in the Markdown header, the finding block, the catalog and the clean check', () => {
    const { markdown } = buildEvidenceReport(fixture(), { thresholds });
    expect(markdown).toContain('- Tuned thresholds: skew ratioWarn 2 (default 3); shuffle minBytes 4294967296 (default 52428800). Findings from these detectors are marked, and their impact estimates are uncalibrated');
    expect(markdown).toContain('- tuned thresholds: ratioWarn 2 (default 3)');
    expect(markdown).toMatch(/- skew \(v1, stage\), thresholds: \{"ratioWarn":2,.*\} \(tuned: ratioWarn 2 \(default 3\)\)/);
    expect(markdown).toContain('(tuned: minBytes 4294967296 (default 52428800))');
  });
});

describe('buildEvidenceReport skipped lines', () => {
  it('reports zero skipped lines and no Markdown line for a clean parse', () => {
    const { json, markdown } = buildEvidenceReport({ ...fixture(), skippedLines: 0 });
    expect(json.summary.skippedLines).toBe(0);
    expect(markdown).not.toContain('Skipped lines');
  });

  it('reports the skipped line count in the summary and the Markdown', () => {
    const { json, markdown } = buildEvidenceReport({ ...fixture(), skippedLines: 6 });
    expect(json.summary.skippedLines).toBe(6);
    expect(markdown).toContain('- Skipped lines: 6');
  });

  it('keeps the count under redaction', () => {
    expect(buildEvidenceReport({ ...fixture(), skippedLines: 2 }, { redact: true }).json.summary.skippedLines).toBe(2);
  });
});

describe('buildEvidenceReport info notes and slow hosts', () => {
  const slowHostStats = (/** @type {string} */ slow) => [
    { host: 'host-a', taskCount: 20, totalDuration: 200000 },
    { host: 'host-b', taskCount: 20, totalDuration: 200000 },
    { host: 'host-c', taskCount: 20, totalDuration: 200000 },
    { host: slow, taskCount: 20, totalDuration: 600000 },
  ];

  function slowHostRun() {
    const fx = fixture();
    // The same host lags in two stages.
    for (const id of [7, 8]) fx.stages.set(id, makeTypedStage({ id, taskCount: 80, hostStats: slowHostStats('host-slow') }));
    return fx;
  }

  it('lists a host that lags in several stages once, with its stages and their evidence', () => {
    const { json, markdown } = buildEvidenceReport(slowHostRun());
    const rows = json.findings.filter(isByHostRow).filter((f) => f.evidence.host === 'host-slow');
    expect(rows).toHaveLength(2);
    expect(markdown.match(/^### Slow Executor Host · \w+ \(host host-slow\)$/gm)).toHaveLength(1);
    const stageLine = (/** @type {ByHostRow} */ r) => `  - stage ${r.stageId}: ${r.impactBand}, hostMeanRatio ${r.value} · hostMeanMs ${r.evidence.hostMeanMs}, hostTaskShare ${r.evidence.hostTaskShare}`;
    expect(markdown).toContain(`- stages:\n${rows.map(stageLine).join('\n')}\n`);
    expect(markdown).not.toMatch(/^### Slow Executor Host · \w+ \(stage \d+\)$/m);
  });

  it('hides info findings from a default filter and counts them as notes', () => {
    const fx = slowHostRun();
    const all = buildEvidenceReport(fx).json.findings;
    const infoCount = all.filter((f) => f.impactBand === 'info').length;
    expect(infoCount).toBeGreaterThan(0);
    const hidden = buildEvidenceReport(fx, { findingsFilter: toFindingsFilter() });
    expect(hidden.json.findings.map((f) => f.impactBand)).not.toContain('info');
    expect(hidden.notesHidden).toBe(infoCount);
    expect(hidden.markdown).toContain(`- Notes hidden: ${infoCount} info finding`);
    expect(hidden.markdown).toContain('--impact critical,warning,info');
  });

  it('lists info findings when the filter names the band, and counts none as hidden', () => {
    const fx = slowHostRun();
    const all = buildEvidenceReport(fx).json.findings;
    for (const filter of [toFindingsFilter(['critical', 'warning', 'info']), toFindingsFilter(undefined, undefined, undefined, 'info')]) {
      const shown = buildEvidenceReport(fx, { findingsFilter: filter });
      expect(shown.json.findings).toEqual(all);
      expect(shown.notesHidden).toBe(0);
      expect(shown.markdown).not.toContain('Notes hidden');
    }
  });

  it('does not call a band the caller excluded a hidden note', () => {
    const { notesHidden } = buildEvidenceReport(slowHostRun(), { findingsFilter: toFindingsFilter(['critical']) });
    expect(notesHidden).toBe(0);
  });

  it('counts a note a type filter would keep, not one it drops anyway', () => {
    const fx = slowHostRun();
    const infoOfType = (/** @type {FindingRow['type']} */ type) => buildEvidenceReport(fx).json.findings.filter((f) => f.impactBand === 'info' && f.type === type).length;
    const { notesHidden } = buildEvidenceReport(fx, { findingsFilter: toFindingsFilter(undefined, ['slowHost']) });
    expect(notesHidden).toBe(infoOfType('slowHost'));
  });
});
