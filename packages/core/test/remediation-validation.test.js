import { describe, it, expect } from 'vitest';
import { auditConfig } from '../src/analyzer.js';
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
    'spark.dynamicAllocation.maxExecutors', 'spark.executor.instances', 'spark.executor.memory',
    'spark.executor.memoryOverhead', 'spark.speculation', 'spark.speculation.quantile',
  ])('drops %s in a local run', (key) => {
    for (const master of ['local', 'local[*]', 'local[4]']) {
      const [f] = dropIneffectiveRemediations([finding({ remediation: [decreaseConf(key)] })], makeApp({ config: { 'spark.master': master } }));
      expect(f.remediation).toEqual([]);
      expect(f.recommendation).toContain(`${key} has no effect in local mode`);
    }
  });

  it('keeps cluster properties on a cluster master, local-cluster included, and properties local mode honors', () => {
    for (const master of ['yarn', 'local-cluster[2,1,1024]', undefined]) {
      const input = [finding({ remediation: [decreaseConf('spark.executor.memory')] })];
      expect(dropIneffectiveRemediations(input, makeApp({ config: master ? { 'spark.master': master } : {} }))[0].remediation).toEqual([decreaseConf('spark.executor.memory')]);
    }
    const shuffle = [finding({ remediation: [decreaseConf('spark.sql.files.maxPartitionBytes')] })];
    expect(dropIneffectiveRemediations(shuffle, makeApp({ config: { 'spark.master': 'local[2]' } }))[0].remediation).toHaveLength(1);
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

  it('keeps the raise and strips the lowering from a run-level finding, naming the other findings', () => {
    const churn = finding({ type: 'autoscalingChurn', remediation: [increaseConf(max)] });
    const idle = finding({ remediation: [decreaseConf(max), decreaseConf('spark.dynamicAllocation.minExecutors')] });
    const [, out] = reconcileOpposingRemediations([churn, idle]);
    expect(out.remediation).toEqual([decreaseConf('spark.dynamicAllocation.minExecutors')]);
    expect(out.recommendation).toBe(`3% idle: lower the cluster. Other findings ask for a higher ${max}, so confirm before lowering it.`);
  });

  it('names the stages that ask for the raise', () => {
    const raises = [3, 1].map((stageId) => finding({ stageId, remediation: [increaseConf(max)] }));
    const [, , out] = reconcileOpposingRemediations([...raises, finding({ remediation: [decreaseConf(max)] })]);
    expect(out.recommendation).toContain(`Stages 1, 3 ask for a higher ${max}, so confirm before lowering it.`);
  });

  it('drops a stage-level lowering finding on a stage that asks for the raise, keeps one on another stage', () => {
    const raise = finding({ stageId: 1, remediation: [increaseConf(max)] });
    const same = finding({ stageId: 1, remediation: [decreaseConf(max)] });
    const other = finding({ stageId: 2, remediation: [decreaseConf(max)] });
    expect(reconcileOpposingRemediations([raise, same, other])).toEqual([raise, other]);
  });

  it('leaves a finding that raises and lowers the same property, and findings with no opposite', () => {
    const both = finding({ remediation: [increaseConf(max), decreaseConf(max)] });
    const lone = finding({ remediation: [decreaseConf('spark.executor.memory')] });
    const [outBoth, outLone] = reconcileOpposingRemediations([both, lone]);
    expect(outBoth).toBe(both);
    expect(outLone).toBe(lone);
  });
});
