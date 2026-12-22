import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeRun } from '../src/analyzed-run.ts';
import { collectRun } from '../src/cli/collect-run.ts';
import { redactRun } from '../src/redact.ts';
import { deserializeRun, FIELDS, serializeRun } from '../src/run-serialization.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const LOGS = [FIXTURES, join(FIXTURES, 'synthetic')]
  .flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith('.ndjson')).sort().map((name) => join(dir, name)));
/** @param {string} path */
const nameOf = (path) => path.slice(FIXTURES.length + 1);

/** @param {string} path */
const analyzed = async (path) => analyzeRun((await collectRun(path)).appModel);

// The run's own fields and its model's fields that `FIELDS` has no entry for.
/** @param {import('../src/analyzed-run.ts').AnalyzedRun} run */
function unserializedFields(run) {
  /** @type {Set<string>} */
  const known = new Set(Object.values(FIELDS).map(({ from }) => from));
  return [
    ...Object.keys(run).filter((key) => key !== 'appModel'),
    ...Object.keys(run.appModel).map((key) => `appModel.${key}`),
  ].filter((path) => !known.has(path));
}

describe('serializeRun and deserializeRun', () => {
  it.each(LOGS.map((path) => [nameOf(path), path]))('round-trip a run of %s', async (_name, path) => {
    const run = await analyzed(path);

    expect(deserializeRun(serializeRun(run))).toEqual(run);
  });

  it('round-trip the task data a snapshot source holds', async () => {
    const run = await analyzed(LOGS[0]);
    const stages = new Map([[1, { metrics: new Float64Array([1, 2]), fieldNames: ['duration'] }]]);
    /** @type {import('../src/analyzed-run.ts').TaskDataSource} */
    const taskData = { kind: 'snapshot', stages };
    const withTaskData = { ...run, taskData };

    expect(deserializeRun(serializeRun(withTaskData))).toEqual(withTaskData);
  });

  it('carry what a worker-backed run fetched so far, since the worker itself is not data', async () => {
    /** @type {import('../src/analyzed-run.ts').TaskDataSource} */
    const taskData = { kind: 'worker', request: () => Promise.reject(new Error('no worker')) };
    const run = { ...(await analyzed(LOGS[0])), taskData };
    const fetched = new Map([[2, { metrics: new Float64Array([3]), fieldNames: ['duration'] }]]);

    expect(deserializeRun(serializeRun(run, fetched)).taskData).toEqual({ kind: 'snapshot', stages: fetched });
    expect(deserializeRun(serializeRun(run)).taskData).toEqual({ kind: 'none' });
  });

  it('write every key FIELDS lists, and nothing else', async () => {
    const serialized = serializeRun(await analyzed(LOGS[0]));

    expect(Object.keys(serialized).sort()).toEqual(Object.keys(FIELDS).sort());
  });
});

describe('the serializer covers the whole run', () => {
  it('leaves out no field of a run or its model', async () => {
    for (const path of LOGS) expect(unserializedFields(await analyzed(path)), nameOf(path)).toEqual([]);
  });

  it('names a field added to the run or its model that no table entry carries', async () => {
    const run = await analyzed(LOGS[0]);
    const grown = { ...run, lineage: [], appModel: { ...run.appModel, parseWarnings: [] } };

    expect(unserializedFields(grown).sort()).toEqual(['appModel.parseWarnings', 'lineage']);
  });
});

describe('redactRun', () => {
  it('follows the policy of every serialized field', async () => {
    const run = await analyzed(LOGS[0]);
    const withHost = { ...run, appModel: { ...run.appModel, unreadableSqlExecutions: [3], skippedLines: 2 } };
    const redacted = serializeRun(redactRun(withHost));
    const original = serializeRun(withHost);

    const fields = /** @type {(keyof import('../src/run-serialization.ts').SerializedRun)[]} */ (Object.keys(FIELDS));
    for (const field of fields) {
      if (FIELDS[field].redaction === 'keep') expect(redacted[field], field).toEqual(original[field]);
    }
    expect(redacted.taskData).toBeNull();
    expect(Object.keys(redacted).sort()).toEqual(Object.keys(FIELDS).sort());
  });

  it('keeps task data, which holds only numbers', async () => {
    const stages = new Map([[1, { metrics: new Float64Array([5]), fieldNames: ['duration'] }]]);
    const run = { ...(await analyzed(LOGS[0])), taskData: { kind: /** @type {const} */ ('snapshot'), stages } };

    expect(redactRun(run).taskData).toEqual(run.taskData);
  });

  it('derives the interpretation from the redacted findings', async () => {
    const run = await analyzed(LOGS[0]);
    const redacted = redactRun(run);
    const ids = new Set([...redacted.catalog, ...redacted.configFindings].map((finding) => finding.id));

    expect(redacted.interpretation.verdict.steps.every((step) => ids.has(step.leadId))).toBe(true);
    expect(Object.keys(redacted.interpretation.savings).every((id) => ids.has(id))).toBe(true);
  });
});
