import { describe, it, expect } from 'vitest';
import {
  buildExportRunData, CORE_VERSION, encodeCollections, EXPORT_DATA_SCHEMA_VERSION, reviveExportCollections,
} from '../src/export-data.js';
import { makeTypedStage, makeApp } from './fixtures/stage-app-fixtures.js';
import { buildHtmlExportData, encodeRunPayload } from '../src/html-export.js';
import { runPayloadScript } from '../src/run-payload.js';
import { auditConfig } from '../src/analyzer.js';
import { analyzeRun } from '../src/analyzed-run.js';
import { TRUNCATED_HOST, TRUNCATED_HOST_FRAGMENT, truncatedFailureRun } from './fixtures/truncated-failure-run.js';
import { interpretRun } from '../src/run-interpretation.js';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const PROVENANCE = { coreVersion: CORE_VERSION, buildId: 'abc123', producer: 'test-producer 1.0.0' };

// A run of hand-made parts, as analyzeRun would hold them: the model carries its parse gaps and the
// interpretation is computed from the findings.
/**
 * @param {import('../src/types.ts').AppModel} appModel
 * @param {import('../src/types.ts').Finding[]} [catalog]
 * @param {import('../src/types.ts').Finding[]} [configFindings]
 * @param {number} [skippedLines]
 * @returns {import('../src/analyzed-run.ts').AnalyzedRun}
 */
function runOf(appModel, catalog = [], configFindings = [], skippedLines = 0) {
  const model = { ...appModel, skippedLines };
  return { appModel: model, catalog, configFindings, interpretation: interpretRun(model, catalog, configFindings), taskData: { kind: 'none' } };
}

/**
 * buildExportRunData with the provenance a producer would pass.
 * @param {import('../src/types.ts').AppModel} appModel
 * @param {import('../src/types.ts').Finding[]} [catalog]
 * @param {import('../src/types.ts').Finding[]} [configFindings]
 * @param {number} [skippedLines]
 */
function exportData(appModel, catalog = [], configFindings = [], skippedLines = 0) {
  return buildExportRunData(runOf(appModel, catalog, configFindings, skippedLines), PROVENANCE);
}

/**
 * The payload as the JSON file carries it.
 * @param {import('../src/export-data.ts').ExportRunData} data
 */
const throughJson = (data) => JSON.parse(JSON.stringify(encodeCollections(data)), reviveExportCollections);

/**
 * @param {Partial<import('../src/types.ts').AppModel>} [overrides]
 * @returns {import('../src/types.ts').AppModel}
 */
function makeAppModel(overrides = {}) {
  return {
    app: makeApp(),
    stages: new Map([[1, makeTypedStage({ id: 1 })]]),
    executors: { added: [], removed: [] },
    sql: new Map(),
    jobs: new Map([[1, {
      id: 1, submissionTime: 0, stageIds: [1], sqlExecutionId: null,
      result: null, succeeded: true, exception: null, completionTime: 1000,
    }]]),
    runAggregates: null,
    evidenceAvailability: null,
    ...overrides,
  };
}

describe('buildExportRunData', () => {
  it('converts the Map-based AppModel into plain arrays keyed the same way the store rebuilds them', () => {
    const appModel = makeAppModel();
    /** @type {import('../src/types.ts').Finding[]} */
    const catalog = [{ id: 'skew-1', type: 'skew', stageId: 1, impactBand: 'warning' }];
    /** @type {import('../src/types.ts').Finding[]} */
    const configFindings = [{ id: 'config-1', type: 'configAudit', property: 'spark.sql.shuffle.partitions', valueText: '200', impactBand: 'info' }];
    const data = exportData(appModel, catalog, configFindings, 2);

    expect(data.schemaVersion).toBe(EXPORT_DATA_SCHEMA_VERSION);
    expect(data.app).toEqual(appModel.app);
    expect(data.stages).toEqual([appModel.stages.get(1)]);
    expect(data.jobs).toEqual([appModel.jobs.get(1)]);
    expect(data.sql).toEqual([]);
    expect(data.executors).toEqual(appModel.executors);
    expect(data.catalog).toEqual(catalog);
    expect(data.configFindings).toEqual(configFindings);
    expect(data.skippedLines).toBe(2);
    expect(data.unreadableSqlExecutions).toBeNull();
    expect(data.taskData).toBeNull();
    expect(data.provenance).toEqual(PROVENANCE);
    expect(data.interpretation).toEqual(runOf(appModel, catalog, configFindings, 2).interpretation);
  });

  it('carries the SQL executions whose start could not be read', () => {
    const data = exportData(makeAppModel({ unreadableSqlExecutions: [4, 9] }));
    expect(data.unreadableSqlExecutions).toEqual([4, 9]);
  });

  it('carries the task durations of the flagged stages only, as plain numbers', () => {
    const fieldNames = ['duration', 'gcTime'];
    /** @param {number[]} metrics */
    const tasks = (metrics) => ({ metrics: new Float64Array(metrics), fieldNames });
    /** @type {import('../src/types.ts').Finding[]} */
    const catalog = [
      { id: 'skew-1', type: 'skew', stageId: 1, impactBand: 'warning' },
      { id: 'gc-1', type: 'gc', stageId: 1, impactBand: 'info' },
      { id: 'skew-3', type: 'skew', stageId: 3, impactBand: 'warning' },
    ];
    const stages = new Map([[1, tasks([10, 1, 20, 2])], [2, tasks([30, 3])], [3, tasks([])]]);
    const run = { ...runOf(makeAppModel(), catalog), taskData: { kind: /** @type {const} */ ('snapshot'), stages } };

    const data = buildExportRunData(run, PROVENANCE);

    expect(throughJson(data).taskData).toEqual([[1, { metrics: [10, 20], fieldNames: ['duration'] }]]);
  });

  it('is JSON-round-trippable (Maps become plain arrays, not objects with numeric keys)', () => {
    const appModel = makeAppModel();
    const data = exportData(appModel);
    const roundTripped = JSON.parse(JSON.stringify(encodeCollections(data)));
    expect(Array.isArray(roundTripped.stages)).toBe(true);
    expect(roundTripped.stages).toEqual(data.stages);
  });

  it('keeps nested Maps and Sets through JSON and back, where plain JSON would leave {}', () => {
    /** @type {Map<number, import('../src/types.ts').RddInfo>} */
    const rddInfo = new Map([[3, {
      id: 3, name: 'cached', callsite: '', storageLevel: { useDisk: false, useMemory: true, deserialized: true, replication: 1 },
      numPartitions: 2, numCachedPartitions: 2, memorySize: 0, diskSize: 0, storageSource: 'rddInfo', stageIds: [1, 2],
    }]]);
    const executorMetrics = new Map([['exec-1', { JVMHeapMemory: 10 }]]);
    const appModel = makeAppModel({
      app: { ...makeApp(), rddInfo },
      stages: new Map([[1, makeTypedStage({ id: 1, executorMetrics })]]),
    });
    const json = JSON.stringify(encodeCollections(exportData(appModel)));
    expect(JSON.parse(json).app.rddInfo).not.toEqual({});

    const revived = JSON.parse(json, reviveExportCollections);
    expect(revived.app.rddInfo).toBeInstanceOf(Map);
    expect([...revived.app.rddInfo.values()]).toEqual([...rddInfo.values()]);
    expect(revived.stages[0].executorMetrics).toEqual(executorMetrics);
    expect(JSON.parse(JSON.stringify({ tags: new Set(['a']) }), reviveExportCollections).tags).toEqual({});
    // `tags` is no SparkAppInfo field; the export keeps whatever Set an app holds.
    const appWithTags = { ...makeApp(), tags: new Set(['a', 'b']) };
    expect(throughJson(exportData(makeAppModel({ app: appWithTags }))).app.tags)
      .toEqual(new Set(['a', 'b']));
  });
});

describe('html-export (shared by the CLI --export-html and the dashboard download)', () => {
  it('buildHtmlExportData carries the config audit, the interpretation and provenance, and redacts only when asked', () => {
    const appModel = makeAppModel({ app: makeApp({ id: 'application_42', config: { 'spark.executor.memory': '1g' } }) });
    const stamp = { buildId: 'abc123', producer: 'test-producer 1.0.0' };
    const run = runOf(appModel, [], auditConfig(appModel.app, appModel.stages), 3);
    const raw = buildHtmlExportData(run, { redact: false, ...stamp });
    expect(raw).toEqual(buildExportRunData(run, PROVENANCE));

    const redacted = buildHtmlExportData(run, { redact: true, ...stamp });
    expect(redacted.app?.id).toBe('app-1');
    expect(JSON.stringify(redacted)).not.toContain('application_42');
  });

  it('redacts the interpretation\'s text with the same pseudonyms as the findings it quotes', () => {
    const appModel = makeAppModel({
      jobs: new Map([[1, {
        id: 1, submissionTime: 0, stageIds: [1], sqlExecutionId: null,
        result: 'JobFailed', succeeded: false, exception: null, completionTime: 1000,
      }]]),
    });
    /** @type {import('../src/types.ts').Finding} */
    const stageFailed = {
      type: 'stageFailed', variant: 'stageFailure', numTasks: 0, memoryBytesSpilled: 0, failedTaskDetails: [], stageId: 1, impactBand: 'critical', recommendation: 'Inspect the driver log.',
      valueText: 'Lost executor on ip-10-1-2-3.ec2.internal', id: 'f1',
    };
    const data = buildHtmlExportData(runOf(appModel, [stageFailed]), { redact: true, buildId: 'b', producer: 'p' });

    expect(JSON.stringify(data)).not.toContain('ip-10-1-2-3');
    expect(data.interpretation.verdict.failureReason).toBe(data.catalog[0].valueText);
    expect(data.interpretation.verdict.steps[0].copyText).toContain(data.catalog[0].valueText);
  });

  it('redacts the failure reason before interpreting, so a reason cut mid-host keeps no fragment of it', () => {
    const appModel = truncatedFailureRun();
    const run = analyzeRun(appModel);
    const data = buildHtmlExportData(run, { redact: true, buildId: 'b', producer: 'p' });
    const { verdict } = data.interpretation;

    expect(verdict.failureReason).toBe('[redacted]');
    expect(JSON.stringify(data)).not.toContain(TRUNCATED_HOST_FRAGMENT);
    // Unredacted, the same run does quote the fragment: the cut is really exercised.
    const raw = buildHtmlExportData(run, { redact: false, buildId: 'b', producer: 'p' });
    expect(raw.interpretation.verdict.failureReason).toContain(TRUNCATED_HOST_FRAGMENT);
    expect(raw.interpretation.verdict.failureReason).not.toContain(TRUNCATED_HOST);
  });

  it('stamps a CORE_VERSION kept equal to packages/core/package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(CORE_VERSION).toBe(pkg.version);
  });

  it('encodeRunPayload is gzip + base64 that Node zlib reads back, across several base64 slices', () => {
    const appModel = makeAppModel({
      stages: new Map(Array.from({ length: 3000 }, (_, i) => [i, makeTypedStage({ id: i, name: `s${i}-${Math.random()}` })])),
    });
    const data = exportData(appModel);
    const base64 = encodeRunPayload(data);
    expect(base64.length).toBeGreaterThan(0x8000 * 2);
    expect(base64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(JSON.parse(gunzipSync(Buffer.from(base64, 'base64')).toString('utf8'))).toEqual(JSON.parse(JSON.stringify(encodeCollections(data))));
  });

  it('runPayloadScript assigns the payload global the export app reads', () => {
    expect(runPayloadScript('QUJD')).toBe('window.__SPARKFORENSICS_RUN_GZ__ = "QUJD";');
  });
});
