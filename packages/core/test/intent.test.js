import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { collectRun } from '../src/cli/collect-run.ts';
import { buildEvidenceReport } from '../src/evidence-report.ts';
import { intentGuards, intentSavings, rankedByIntent, rightSizingTimeCostMs } from '../src/intent.ts';
import { decreaseConf, increaseConf, setConf, codeFix } from '../src/remediation.ts';

/** @param {string} name */
const fixtureModel = async (name) => (await collectRun(fileURLToPath(new URL(`./fixtures/synthetic/${name}.ndjson`, import.meta.url)))).appModel;

/** @param {Partial<import('../src/types.ts').ImpactEstimate>} fields @returns {import('../src/types.ts').ImpactEstimate} */
const estimate = (fields) => ({ basis: 'serial', wallClock: null, estimateMethod: 'measured', ...fields });

describe('intentSavings', () => {
  it('reads wall-clock time for performance', () => {
    expect(intentSavings(estimate({ wallClock: { low: 1, high: 900 } }), 'performance'))
      .toEqual({ unit: 'wallClockMs', value: 900 });
  });

  it('reads busy core time for cost, then idle core time, then core-unit raw waste', () => {
    expect(intentSavings(estimate({ coreTimeMs: { low: 1, high: 50 }, idleCoreTimeMs: { low: 9, high: 9 } }), 'cost')).toEqual({ unit: 'coreMs', value: 50 });
    expect(intentSavings(estimate({ idleCoreTimeMs: { low: 9, high: 9 } }), 'cost')).toEqual({ unit: 'coreMs', value: 9 });
    expect(intentSavings(estimate({ rawWaste: { value: 2, unit: 'coreHours' } }), 'cost')).toEqual({ unit: 'coreMs', value: 7_200_000 });
  });

  it('has no figure where the estimate holds none on the axis', () => {
    expect(intentSavings(estimate({ wallClock: { low: 1, high: 5 } }), 'cost')).toBeNull();
    expect(intentSavings(estimate({ rawWaste: { value: 10, unit: 'ms' } }), 'cost')).toBeNull();
    expect(intentSavings(estimate({ coreTimeMs: { low: 1, high: 5 } }), 'performance')).toBeNull();
    expect(intentSavings(undefined, 'cost')).toBeNull();
  });
});

describe('intentGuards', () => {
  const remediation = [
    increaseConf('spark.executor.memory'), decreaseConf('spark.dynamicAllocation.maxExecutors'),
    increaseConf('spark.sql.shuffle.partitions'), setConf('spark.speculation', true), codeFix('Salt the key.'),
  ];

  it('flags a capacity increase under cost and says its size is not estimated', () => {
    const [guard, ...rest] = intentGuards(remediation, 'cost');
    expect(rest).toEqual([]);
    expect(guard.key).toBe('spark.executor.memory');
    expect(guard.reason).toContain('costs more');
    expect(guard.reason).toContain('not estimated');
  });

  it('flags a capacity decrease under performance', () => {
    const [guard, ...rest] = intentGuards(remediation, 'performance');
    expect(rest).toEqual([]);
    expect(guard.key).toBe('spark.dynamicAllocation.maxExecutors');
    expect(guard.reason).toContain('take longer');
    expect(guard.reason).toContain('not estimated');
  });

  it('sizes a capacity decrease with the modeled time cost instead of calling it not estimated', () => {
    const [slower] = intentGuards(remediation, 'performance', 90_000);
    expect(slower.reason).toContain('1m 30s longer');
    expect(slower.reason).not.toContain('not estimated');
    const [same] = intentGuards(remediation, 'performance', 0);
    expect(same.reason).toContain('no longer');
    expect(same.reason).not.toContain('not estimated');
  });
});

describe('rankedByIntent', () => {
  it('puts the largest figure first and keeps the order of items with none', () => {
    const items = [{ n: 'a', v: null }, { n: 'b', v: 2 }, { n: 'c', v: null }, { n: 'd', v: 9 }];
    expect(rankedByIntent(items, (i) => i.v).map((i) => i.n)).toEqual(['d', 'b', 'a', 'c']);
  });
});

describe('rightSizingTimeCostMs', () => {
  it('is how much longer the modeled stages run than the observed ones', () => {
    expect(rightSizingTimeCostMs({ observedActiveMs: 10_000, modeledActiveMs: 11_500 })).toBe(1_500);
    expect(rightSizingTimeCostMs({ observedActiveMs: 10_000, modeledActiveMs: 10_000 })).toBe(0);
  });
});

describe('buildEvidenceReport with an intent', () => {
  it('leaves the report as it is without one', async () => {
    const appModel = await fixtureModel('right-sizing');
    const { json } = buildEvidenceReport(appModel, { markdown: false });
    expect(json).not.toHaveProperty('intent');
    expect(json.findings.every((row) => !('intentNote' in row))).toBe(true);
  });

  it('shows the modeled time cost of right-sizing under both intents, and sizes its capacity cut under performance', async () => {
    // Every stage runs 8 tasks on 16 cores, so at 8 cores each stage still runs in one wave: no time cost.
    const appModel = await fixtureModel('right-sizing');
    const cost = buildEvidenceReport(appModel, { markdown: false, intent: 'cost' }).json;
    expect(cost.intent).toBe('cost');
    const row = cost.findings.find((r) => r.type === 'rightSizing');
    if (row?.type !== 'rightSizing') throw new Error('expected a rightSizing row');
    expect(row.value).toBe(8);
    expect(row.intentNote?.timeCostMs).toBe(0);
    expect(row.intentNote?.guards).toEqual([]);

    const performance = buildEvidenceReport(appModel, { markdown: false, intent: 'performance' }).json;
    const perfRow = performance.findings.find((r) => r.type === 'rightSizing');
    expect(perfRow?.intentNote?.timeCostMs).toBe(0);
    const cut = perfRow?.intentNote?.guards.find((g) => g.key === 'spark.executor.instances');
    expect(cut?.reason).toContain('no longer');
    expect(cut?.reason).not.toContain('not estimated');
  });

  it('says a zero right-sizing time cost in words in the Markdown, not as a dash', async () => {
    // Same fixture property as above: one wave at 8 cores, so the model adds no time.
    const appModel = await fixtureModel('right-sizing');
    const { markdown } = buildEvidenceReport(appModel, {
      intent: 'cost', findingsFilter: { minBand: 'info' },
    });
    const line = markdown.split('\n').find((l) => l.startsWith('- time cost:'));
    expect(line).toBe('- time cost: none, the model puts the stages no longer at the suggested size');
  });

  it('guards the autoscaling-churn fixes that hold more capacity under cost', async () => {
    const appModel = await fixtureModel('autoscaling-churn');
    const { json } = buildEvidenceReport(appModel, { markdown: false, intent: 'cost' });
    const row = json.findings.find((r) => r.type === 'autoscalingChurn');
    expect(row?.intentNote?.guards.map((g) => g.key).sort()).toEqual([
      'spark.dynamicAllocation.executorIdleTimeout', 'spark.dynamicAllocation.maxExecutors',
    ]);
  });

  it('orders findings by the intent figure, and lists the guard in the Markdown', async () => {
    const appModel = await fixtureModel('autoscaling-churn');
    const { json, markdown } = buildEvidenceReport(appModel, { intent: 'cost' });
    const figures = json.findings.map((row) => row.intentNote?.savings?.value ?? null);
    const withFigure = figures.filter((v) => v !== null);
    expect(withFigure).toEqual([...withFigure].sort((a, b) => b - a));
    expect(figures.slice(0, withFigure.length)).toEqual(withFigure);
    expect(markdown).toContain('- Intent: cost.');
    expect(markdown).toContain('- intent guard: Raising spark.dynamicAllocation.executorIdleTimeout');
  });
});
