import { describe, it, expect } from 'vitest';
import { analyzedRunFrom } from './fixtures/analyzed-run.js';
import { makeApp, makeTypedStage } from './fixtures/stage-app-fixtures.js';
import { FINDING_PRESENTATION } from '../src/finding-presentation.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// A 4 GiB executor with 4 cores: (4096 - 300) MiB * 0.6 / 4 = 569.4 MiB (597 MB) of execution memory per task slot.
const FOUR_CORES = { 'spark.executor.memory': '4g', 'spark.executor.cores': '4' };
/** @type {Partial<import('../src/types.ts').Stage>} */
const VOLUME = { taskCount: 200, shuffleReadBytes: 40 * GiB, memoryBytesSpilled: 5 * GiB, spillClassification: 'volume', peakExecutionMemoryMax: 520 * MiB };

/** @param {import('../src/finding-types.ts').Finding} f @returns {f is import('../src/finding-types.ts').SpillFinding} */
const isSpill = (f) => f.type === 'spill';

/** @param {import('../src/analyzed-run.ts').AnalyzedRun} run */
function spillFinding(run) {
  const finding = run.catalog.find(isSpill);
  if (finding === undefined) throw new Error('The run has no spill finding.');
  return finding;
}

/**
 * @param {Partial<import('../src/types.ts').Stage>} stage
 * @param {Record<string, string>} [config]
 */
function spillOf(stage, config = FOUR_CORES, sparkVersion = '3.5.0') {
  const cores = Number(config['spark.executor.cores']);
  const app = makeApp({ config, sparkVersion, resources: { executor: { cores, memoryMB: 4096 } } });
  return spillFinding(analyzedRunFrom({ app, stages: new Map([[1, makeTypedStage({ id: 1, ...stage })]]) }));
}
/** @param {import('../src/finding-types.ts').SpillFinding} f */
const keys = (f) => (f.remediation ?? []).map((r) => (r.kind === 'conf' ? r.key : undefined));

describe('spill advice from execution memory per task slot', () => {
  it('lowers the executor cores and sizes the shuffle partitions when a task fills its slot', () => {
    const f = spillOf(VOLUME);
    expect(f.recommendation).toContain('raise spark.sql.shuffle.partitions to 320, lower spark.executor.cores to 2 (each of the 4 task slots gets 597 MB of execution memory and a task peaked at 545 MB) or increase executor memory');
    expect(f.remediation).toEqual([
      { kind: 'conf', surface: 'config', key: 'spark.sql.shuffle.partitions', direction: 'increase', suggested: 320, alternative: 1 },
      { kind: 'conf', surface: 'infra', key: 'spark.executor.cores', direction: 'decrease', suggested: 2, alternative: 2 },
      { kind: 'conf', surface: 'infra', key: 'spark.executor.memory', direction: 'increase', suggested: null, alternative: 3 },
    ]);
  });

  it('uses the logged spark.memory.fraction for the share', () => {
    expect(keys(spillOf(VOLUME, { ...FOUR_CORES, 'spark.memory.fraction': '0.3' }))).toContain('spark.executor.cores');
    expect(keys(spillOf({ ...VOLUME, peakExecutionMemoryMax: 200 * MiB }, { ...FOUR_CORES, 'spark.memory.fraction': '0.8' }))).not.toContain('spark.executor.cores');
  });

  it('leaves the partition count out when the configured one already reaches the ideal size', () => {
    const f = spillOf({ ...VOLUME, shuffleReadBytes: 20 * GiB });
    expect(f.recommendation).toContain('raise spark.sql.shuffle.partitions, lower spark.executor.cores to 2');
    expect(f.remediation?.[0]).toEqual({ kind: 'conf', surface: 'config', key: 'spark.sql.shuffle.partitions', direction: 'increase', suggested: null, alternative: 1 });
  });

  it('leaves the cores alone when the peak is well under the share', () => {
    const f = spillOf({ ...VOLUME, peakExecutionMemoryMax: 100 * MiB });
    expect(keys(f)).toEqual(['spark.sql.shuffle.partitions', 'spark.executor.memory']);
    expect(f.recommendation).not.toContain('spark.executor.cores');
  });

  it('leaves the cores alone for a single-core executor', () => {
    const f = spillOf(VOLUME, { 'spark.executor.memory': '4g', 'spark.executor.cores': '1' });
    expect(keys(f)).not.toContain('spark.executor.cores');
  });

  it('leaves the cores alone for a spill that is not volume-driven', () => {
    expect(keys(spillOf({ ...VOLUME, spillClassification: 'unclassified' }))).not.toContain('spark.executor.cores');
  });

  it('adds the lever to a stage that reads no shuffle', () => {
    const f = spillOf({ ...VOLUME, shuffleReadBytes: 0, inputBytes: 20 * GiB });
    expect(f.recommendation).toContain('this stage reads no shuffle, so lower spark.executor.cores to 2 (');
    expect(keys(f)).toEqual(['spark.executor.cores', 'spark.executor.memory']);
    expect(FINDING_PRESENTATION.spill.genericRecommendation(f)).toContain('lower spark.executor.cores so each task gets more memory');
  });

  it('reads the cores from the executors when the log does not record spark.executor.cores', () => {
    const app = makeApp({ config: { 'spark.executor.memory': '4g' }, sparkVersion: '3.5.0' });
    /** @param {string} executorId @param {number} totalCores @returns {import('../src/types.ts').ExecutorAddedEvent} */
    const executorAdded = (executorId, totalCores) => ({ kind: 'added', executorId, timestamp: 0, host: 'host', totalCores, resourceProfileId: null });
    const added = [executorAdded('1', 4), executorAdded('2', 4)];
    const stages = new Map([[1, makeTypedStage({ id: 1, ...VOLUME })]]);
    const f = spillFinding(analyzedRunFrom({ app, stages, executors: { added: added, removed: [] } }));
    expect(keys(f)).toContain('spark.executor.cores');
    const mixed = [added[0], executorAdded('2', 8)];
    expect(keys(spillFinding(analyzedRunFrom({ app, stages, executors: { added: mixed, removed: [] } })))).not.toContain('spark.executor.cores');
  });

  it('names the coalesce floor when AQE merged the shuffle into too few tasks', () => {
    const sql = new Map([[3, { id: 3, planTree: { name: 'AdaptiveSparkPlan', detail: 'isFinalPlan=true', metrics: [], children: [] } }]]);
    const app = makeApp({ config: { ...FOUR_CORES, 'spark.sql.shuffle.partitions': '400' }, sparkVersion: '3.5.0', resources: { executor: { cores: 4, memoryMB: 4096 } } });
    const stage = makeTypedStage({ id: 1, sqlExecutionId: 3, ...VOLUME, taskCount: 100 });
    const f = spillFinding(analyzedRunFrom({ app, stages: new Map([[1, stage]]), sql }));
    expect(f.recommendation).toContain('set spark.sql.adaptive.coalescePartitions.minPartitionNum to 320, lower spark.executor.cores to 2');
    expect(f.remediation).toContainEqual({ kind: 'conf', surface: 'config', key: 'spark.sql.adaptive.coalescePartitions.minPartitionNum', direction: 'set', suggested: 320, alternative: 1 });
    expect(FINDING_PRESENTATION.spill.genericRecommendation(f)).toContain('or raise spark.sql.adaptive.coalescePartitions.minPartitionNum');
  });

  it('raises the configured count instead of the coalesce floor when the count is too low', () => {
    const sql = new Map([[3, { id: 3, planTree: { name: 'AdaptiveSparkPlan', detail: 'isFinalPlan=true', metrics: [], children: [] } }]]);
    const app = makeApp({ config: { ...FOUR_CORES, 'spark.sql.shuffle.partitions': '200' }, sparkVersion: '3.5.0', resources: { executor: { cores: 4, memoryMB: 4096 } } });
    const stage = makeTypedStage({ id: 1, sqlExecutionId: 3, ...VOLUME, taskCount: 100 });
    const f = spillFinding(analyzedRunFrom({ app, stages: new Map([[1, stage]]), sql }));
    expect(f.recommendation).toContain('so each partition is smaller, raise spark.sql.shuffle.partitions to 320, lower spark.executor.cores to 2');
    expect(keys(f)).toEqual(['spark.sql.adaptive.advisoryPartitionSizeInBytes', 'spark.sql.shuffle.partitions', 'spark.executor.cores', 'spark.executor.memory']);
    expect(f.remediation).toContainEqual({ kind: 'conf', surface: 'config', key: 'spark.sql.shuffle.partitions', direction: 'increase', suggested: 320, alternative: 1 });
    const generic = FINDING_PRESENTATION.spill.genericRecommendation(f);
    expect(generic).toContain('lower spark.sql.adaptive.advisoryPartitionSizeInBytes');
    expect(generic).toContain('raise spark.sql.shuffle.partitions');
    expect(generic).not.toContain('minPartitionNum');
  });

  it('leaves the coalesce floor out when parallelismFirst is off', () => {
    const sql = new Map([[3, { id: 3, planTree: { name: 'AdaptiveSparkPlan', detail: 'isFinalPlan=true', metrics: [], children: [] } }]]);
    const config = { ...FOUR_CORES, 'spark.sql.shuffle.partitions': '400', 'spark.sql.adaptive.coalescePartitions.parallelismFirst': 'false' };
    const app = makeApp({ config, sparkVersion: '3.5.0', resources: { executor: { cores: 4, memoryMB: 4096 } } });
    const stage = makeTypedStage({ id: 1, sqlExecutionId: 3, ...VOLUME, taskCount: 100 });
    const f = spillFinding(analyzedRunFrom({ app, stages: new Map([[1, stage]]), sql }));
    expect(keys(f)).toEqual(['spark.sql.adaptive.advisoryPartitionSizeInBytes', 'spark.executor.cores', 'spark.executor.memory']);
    expect(f.recommendation).not.toContain('minPartitionNum');
  });

  it('sizes no partition count under AQE coalescing when the peak is well under the share', () => {
    const sql = new Map([[3, { id: 3, planTree: { name: 'AdaptiveSparkPlan', detail: 'isFinalPlan=true', metrics: [], children: [] } }]]);
    for (const partitions of ['400', '200']) {
      const app = makeApp({ config: { ...FOUR_CORES, 'spark.sql.shuffle.partitions': partitions }, sparkVersion: '3.5.0', resources: { executor: { cores: 4, memoryMB: 4096 } } });
      const stage = makeTypedStage({ id: 1, sqlExecutionId: 3, ...VOLUME, taskCount: 100, peakExecutionMemoryMax: 100 * MiB });
      const f = spillFinding(analyzedRunFrom({ app, stages: new Map([[1, stage]]), sql }));
      expect(keys(f)).toEqual(['spark.sql.adaptive.advisoryPartitionSizeInBytes', 'spark.executor.memory']);
    }
  });

  it('names the count raise in the group line when the count is initialPartitionNum', () => {
    const sql = new Map([[3, { id: 3, planTree: { name: 'AdaptiveSparkPlan', detail: 'isFinalPlan=true', metrics: [], children: [] } }]]);
    const config = { ...FOUR_CORES, 'spark.sql.adaptive.coalescePartitions.initialPartitionNum': '200' };
    const app = makeApp({ config, sparkVersion: '3.5.0', resources: { executor: { cores: 4, memoryMB: 4096 } } });
    const stage = makeTypedStage({ id: 1, sqlExecutionId: 3, ...VOLUME, taskCount: 100 });
    const f = spillFinding(analyzedRunFrom({ app, stages: new Map([[1, stage]]), sql }));
    expect(f.remediation).toContainEqual({ kind: 'conf', surface: 'config', key: 'spark.sql.adaptive.coalescePartitions.initialPartitionNum', direction: 'increase', suggested: 320, alternative: 1 });
    const generic = FINDING_PRESENTATION.spill.genericRecommendation(f);
    expect(generic).toContain(' or raise spark.sql.adaptive.coalescePartitions.initialPartitionNum');
    expect(generic).not.toContain('spark.sql.shuffle.partitions');
  });
});
