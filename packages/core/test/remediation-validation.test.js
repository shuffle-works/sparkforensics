import { describe, it, expect } from 'vitest';
import { auditConfig } from '../src/analyzer.js';
import { idleCapacityFix } from '../src/detectors/fixes.js';
import { coreFindingGenericRecommendation } from '../src/finding-generic-recommendation.js';
import { dropIneffectiveRemediations, reconcileOpposingRemediations } from '../src/remediation-validation.js';
import { decreaseConf, increaseConf, setConf, codeFix } from '../src/remediation.js';
import { releaseIntroducing } from '../src/spark-conf.js';
import { makeApp, makeTypedStage } from './fixtures/stage-app-fixtures.js';

/** @param {Record<string, unknown>} overrides */
const finding = (overrides) => /** @type {import('../src/types.ts').Finding} */ (/** @type {unknown} */ ({
  type: 'utilization', stageId: null, impactBand: 'warning', recommendation: '3% idle: lower the cluster.', ...overrides,
}));

describe('releaseIntroducing', () => {
  it('names the release for a key a known older version lacks', () => {
    expect(releaseIntroducing('3.3.2', 'spark.sql.execution.pythonUDF.arrow.enabled')).toBe('3.4');
    expect(releaseIntroducing('3.4.0', 'spark.sql.execution.pythonUDF.arrow.enabled')).toBeUndefined();
  });
  it('stays silent for an unrecorded version and for a key present on every release', () => {
    expect(releaseIntroducing(null, 'spark.sql.execution.pythonUDF.arrow.enabled')).toBeUndefined();
    expect(releaseIntroducing('3.0.1', 'spark.executor.memory')).toBeUndefined();
  });
});

describe('dropIneffectiveRemediations', () => {
  const arrow = 'spark.sql.execution.pythonUDF.arrow.enabled';

  it('drops a property the run\'s Spark version does not have and says why', () => {
    const [f] = dropIneffectiveRemediations([finding({ remediation: [setConf(arrow, true), codeFix('use a pandas UDF')] })], makeApp({ sparkVersion: '3.3.0' }));
    expect(f.remediation).toEqual([codeFix('use a pandas UDF')]);
    expect(f.recommendation).toBe(`3% idle: lower the cluster. ${arrow} does not exist before Spark 3.4, so the remediation leaves it out.`);
  });

  it('keeps the property on a version that has it, and on an unrecorded one', () => {
    const input = [finding({ remediation: [setConf(arrow, true)] })];
    for (const sparkVersion of ['3.4.0', undefined]) {
      const [f] = dropIneffectiveRemediations(input, makeApp({ sparkVersion }));
      expect(f.remediation).toEqual([setConf(arrow, true)]);
      expect(f.recommendation).toBe('3% idle: lower the cluster.');
    }
  });

  it.each([
    'spark.dynamicAllocation.maxExecutors', 'spark.executor.instances',
    'spark.executor.memoryOverhead', 'spark.speculation', 'spark.speculation.quantile',
  ])('drops %s in a local run', (key) => {
    for (const master of ['local', 'local[*]', 'local[4]']) {
      const [f] = dropIneffectiveRemediations([finding({ remediation: [decreaseConf(key)] })], makeApp({ config: { 'spark.master': master } }));
      expect(f.remediation).toEqual([]);
      expect(f.removedRemediation).toEqual([{ key, cause: 'ineffective', reason: `${key} has no effect in local mode, so the remediation leaves it out.` }]);
      expect(f.recommendation).toBe(`3% idle: no config change applies to this run, since ${key} has no effect in local mode.`);
    }
  });

  it('words an idle-capacity finding of a local run as needing no config change, never as dynamic allocation already on', () => {
    const app = makeApp({ config: { 'spark.master': 'local[*]' } });
    const fix = idleCapacityFix(app, 'either reduce cluster size (spark.executor.instances) or enable dynamic allocation', 'Dynamic allocation is already on, so reduce cluster size');
    const idle = finding({ type: 'memoryUtilization', variant: 'idleCores', recommendation: `40% of available core-time ran no task: ${fix.text}.`, remediation: fix.remediation });
    const [f] = dropIneffectiveRemediations([idle], app);
    expect(f.remediation).toEqual([]);
    expect(f.removedRemediation?.map((r) => r.key)).toEqual(['spark.executor.instances', 'spark.dynamicAllocation.enabled']);
    expect(f.recommendation).toBe('40% of available core-time ran no task: no config change applies to this run, since spark.executor.instances has no effect in local mode and spark.dynamicAllocation.enabled has no effect in local mode.');
    expect(coreFindingGenericRecommendation(f)).toMatch(/^No config change applies/);
    expect(coreFindingGenericRecommendation(finding({ type: 'utilization', remediation: [], removedRemediation: f.removedRemediation }))).toMatch(/^No config change applies/);
  });

  it('never reads a speculation switch removed in a local run as speculation already on', () => {
    const app = makeApp({ config: { 'spark.master': 'local[2]' } });
    /** @param {import('../src/finding-types.ts').Remediation[]} remediation */
    const slow = (remediation) => finding({ type: 'slowHost', stageId: 1, recommendation: 'h1 may carry one heavy stage: consider enabling spark.speculation.', remediation });
    const [alone] = dropIneffectiveRemediations([slow([setConf('spark.speculation', true)])], app);
    expect(alone.recommendation).toBe('h1 may carry one heavy stage: no config change applies to this run, since spark.speculation has no effect in local mode.');
    expect(coreFindingGenericRecommendation(alone)).toMatch(/^No config change applies/);
    const [withOther] = dropIneffectiveRemediations([slow([setConf('spark.speculation', true), codeFix('repartition')])], app);
    expect(withOther.remediation).toEqual([codeFix('repartition')]);
    expect(coreFindingGenericRecommendation(withOther)).not.toMatch(/already on/);
    expect(coreFindingGenericRecommendation(slow([]))).toMatch(/already on/);
  });

  it('keeps cluster properties on a cluster master, local-cluster included, and properties local mode honors', () => {
    for (const master of ['yarn', 'local-cluster[2,1,1024]', undefined]) {
      const input = [finding({ remediation: [decreaseConf('spark.executor.memory')] })];
      expect(dropIneffectiveRemediations(input, makeApp({ config: master ? { 'spark.master': master } : {} }))[0].remediation).toEqual([decreaseConf('spark.executor.memory')]);
    }
    const shuffle = [finding({ remediation: [decreaseConf('spark.sql.files.maxPartitionBytes')] })];
    expect(dropIneffectiveRemediations(shuffle, makeApp({ config: { 'spark.master': 'local[2]' } }))[0].remediation).toHaveLength(1);
  });

  it('gives a local low-GC finding a generic line that names spark.driver.memory, the property its remediation changes', () => {
    const low = finding({ type: 'gc', stageId: 1, direction: 'low', recommendation: 'GC consumed only 1% of executor run time: consider reducing spark.executor.memory for cost savings.', remediation: [decreaseConf('spark.executor.memory')] });
    const [f] = dropIneffectiveRemediations([low], makeApp({ config: { 'spark.master': 'local[*]' } }));
    expect(f.remediation).toEqual([decreaseConf('spark.driver.memory')]);
    expect(coreFindingGenericRecommendation(f)).toMatch(/spark\.driver\.memory/);
    expect(coreFindingGenericRecommendation(low)).not.toMatch(/spark\.driver\.memory/);
  });

  it('returns the same finding when nothing is dropped', () => {
    const input = [finding({ remediation: [decreaseConf('spark.executor.memory')] })];
    expect(dropIneffectiveRemediations(input, null)[0]).toBe(input[0]);
  });

  it('applies to the configuration findings of a local run', () => {
    const app = makeApp({ config: { 'spark.master': 'local[*]' }, resources: { executor: { memoryMB: 8192, memoryOverheadMB: 100 } } });
    const audit = auditConfig(app, new Map([[1, makeTypedStage()]]));
    expect(audit.flatMap((f) => f.remediation ?? []).filter((r) => r.kind === 'conf' && r.key === 'spark.executor.memoryOverhead')).toEqual([]);
  });
});

describe('reconcileOpposingRemediations', () => {
  const max = 'spark.dynamicAllocation.maxExecutors';
  const min = 'spark.dynamicAllocation.minExecutors';
  const memory = 'spark.executor.memory';

  it('keeps an idle-capacity lowering of the executor cap and strips the churn finding\'s raise', () => {
    const churn = finding({ type: 'autoscalingChurn', recommendation: '70% churn: widen the bounds.', remediation: [increaseConf('spark.dynamicAllocation.executorIdleTimeout'), decreaseConf(min), increaseConf(max)] });
    const idle = finding({ remediation: [decreaseConf(max), decreaseConf(min)] });
    const [outChurn, outIdle] = reconcileOpposingRemediations([churn, idle]);
    expect(outIdle).toBe(idle);
    expect(outChurn.remediation).toEqual([increaseConf('spark.dynamicAllocation.executorIdleTimeout'), decreaseConf(min)]);
    expect(outChurn.removedRemediation).toEqual([{ key: max, cause: 'conflict', reason: `Other findings ask for a lower ${max}, so confirm before raising it.` }]);
    expect(outChurn.recommendation).toBe(`70% churn: widen the bounds. Other findings ask for a lower ${max}, so confirm before raising it.`);
  });

  it('leaves the executor floor alone when one finding raises it and another lowers it', () => {
    const cold = finding({ type: 'coldStart', remediation: [increaseConf(min)] });
    const idle = finding({ remediation: [decreaseConf(min)] });
    expect(reconcileOpposingRemediations([cold, idle])).toEqual([cold, idle]);
  });

  it('keeps a raise of executor memory and strips the lowering from a run-level finding, naming the stages', () => {
    const raises = [3, 1].map((stageId) => finding({ stageId, remediation: [increaseConf(memory)] }));
    const heap = finding({ type: 'memoryUtilization', variant: 'memoryBand', recommendation: '3% idle: lower the cluster.', remediation: [decreaseConf(memory)] });
    const [, , out] = reconcileOpposingRemediations([...raises, heap]);
    expect(out.remediation).toEqual([]);
    expect(out.recommendation).toBe(`3% idle: lower the cluster. Stages 1, 3 ask for a higher ${memory}, so confirm before lowering it.`);
    expect(coreFindingGenericRecommendation(out)).toBe(coreFindingGenericRecommendation(heap));
  });

  it('drops a stage-level lowering finding on a stage that asks for the raise, keeps one on another stage', () => {
    const raise = finding({ stageId: 1, remediation: [increaseConf(memory)] });
    const same = finding({ stageId: 1, remediation: [decreaseConf(memory)] });
    const other = finding({ stageId: 2, remediation: [decreaseConf(memory)] });
    expect(reconcileOpposingRemediations([raise, same, other])).toEqual([raise, other]);
  });

  it('leaves a finding that raises and lowers the same property, and findings with no opposite', () => {
    const both = finding({ remediation: [increaseConf(memory), decreaseConf(memory)] });
    const lone = finding({ remediation: [decreaseConf(max)] });
    const [outBoth, outLone] = reconcileOpposingRemediations([both, lone]);
    expect(outBoth).toBe(both);
    expect(outLone).toBe(lone);
  });
});
