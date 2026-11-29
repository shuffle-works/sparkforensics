import { describe, it, expect } from 'vitest';
import { buildConfigPatch } from '../src/config-patch.ts';
import { patchChoiceSubject, renderConfigPatch } from '../src/config-patch-format.ts';
import { increaseConf, decreaseConf, setConf, codeFix, alternatives } from '../src/remediation.ts';
import { idleCapacityFix } from '../src/detectors/fixes.ts';

/** @typedef {import('../src/types.ts').Finding} Finding */

/**
 * A finding that carries only what the patch reads.
 * @param {import('../src/finding-types.ts').Remediation[]} remediation
 * @param {'critical' | 'warning' | 'info'} impactBand
 * @param {string} type
 * @param {number | undefined} stageId
 * @returns {Finding}
 */
const finding = (remediation, impactBand = 'warning', type = 'spill', stageId = /** @type {number | undefined} */ (undefined)) => /** @type {Finding} */ (/** @type {unknown} */ ({ type, impactBand, remediation, stageId }));

describe('buildConfigPatch', () => {
  it('collects conf remediations that carry a value and ignores code fixes', () => {
    const patch = buildConfigPatch([
      finding([increaseConf('spark.sql.shuffle.partitions', 800), codeFix('salt the key'), setConf('spark.sql.adaptive.enabled', true)]),
    ]);
    expect(patch.properties).toEqual([
      { key: 'spark.sql.shuffle.partitions', value: '800' },
      { key: 'spark.sql.adaptive.enabled', value: 'true' },
    ]);
    expect(patch.withoutValue).toEqual([]);
  });

  // autoscalingChurn lowers minExecutors and raises maxExecutors, both without a value: the
  // direction is the only instruction left, and opposite moves on one property must both show.
  it('keeps the direction of each property without a value', () => {
    const patch = buildConfigPatch([
      finding([decreaseConf('spark.dynamicAllocation.minExecutors'), increaseConf('spark.dynamicAllocation.maxExecutors')], 'critical'),
      finding([increaseConf('spark.dynamicAllocation.minExecutors'), decreaseConf('spark.dynamicAllocation.minExecutors')], 'info'),
    ]);
    expect(patch.withoutValue).toEqual([
      { key: 'spark.dynamicAllocation.minExecutors', direction: 'decrease' },
      { key: 'spark.dynamicAllocation.maxExecutors', direction: 'increase' },
      { key: 'spark.dynamicAllocation.minExecutors', direction: 'increase' },
    ]);
  });

  it('lists a property with no suggested value instead of inventing one', () => {
    const patch = buildConfigPatch([finding([decreaseConf('spark.executor.instances')])]);
    expect(patch.properties).toEqual([]);
    expect(patch.withoutValue).toEqual([{ key: 'spark.executor.instances', direction: 'decrease' }]);
  });

  it('does not list a property as valueless when another finding gives it a value', () => {
    const patch = buildConfigPatch([
      finding([increaseConf('spark.executor.memory')], 'info'),
      finding([increaseConf('spark.executor.memory', '8g')], 'critical'),
    ]);
    expect(patch.properties).toEqual([{ key: 'spark.executor.memory', value: '8g' }]);
    expect(patch.withoutValue).toEqual([]);
  });

  it('keeps the higher-ranked finding\'s value and reports the conflict', () => {
    const patch = buildConfigPatch([
      finding([increaseConf('spark.sql.shuffle.partitions', 400)], 'info'),
      finding([increaseConf('spark.sql.shuffle.partitions', 800)], 'critical'),
      finding([increaseConf('spark.sql.shuffle.partitions', 800)], 'warning'),
    ]);
    expect(patch.properties).toEqual([{ key: 'spark.sql.shuffle.partitions', value: '800' }]);
    expect(patch.conflicts).toEqual([{ key: 'spark.sql.shuffle.partitions', kept: '800', dropped: ['400'] }]);
  });

  it('returns an empty patch without remediations', () => {
    expect(buildConfigPatch([finding([])])).toEqual({ properties: [], withoutValue: [], conflicts: [], alternatives: [] });
  });

  // The "either reduce cluster size or enable dynamic allocation" fix of an idle-capacity finding
  // offers two options; applying both would be a change no detector recommends.
  it('lists an either/or fix as options to choose from, never merged into the patch', () => {
    const idle = idleCapacityFix(/** @type {any} */ ({ config: {} }), 'either reduce cluster size or enable dynamic allocation', 'lower it');
    const patch = buildConfigPatch([finding(idle.remediation, 'warning', 'utilization')]);
    expect(patch.properties).toEqual([]);
    expect(patch.withoutValue).toEqual([]);
    expect(patch.alternatives).toEqual([{
      findingType: 'utilization',
      stageId: null,
      options: [
        { properties: [{ key: 'spark.executor.instances', value: null, direction: 'decrease' }], codeChanges: [] },
        { properties: [{ key: 'spark.dynamicAllocation.enabled', value: 'true', direction: 'set' }], codeChanges: [] },
      ],
    }]);
  });

  it('keeps an option of several entries whole, lists a code option and dedupes the same choice', () => {
    const remediation = alternatives(
      [increaseConf('spark.sql.shuffle.partitions', 800), setConf('spark.sql.adaptive.coalescePartitions.minPartitionNum', 800)],
      [codeFix('repartition the input')],
      [increaseConf('spark.executor.memory')],
    );
    const patch = buildConfigPatch([finding(remediation, 'warning', 'spill', 3), finding(remediation, 'warning', 'spill', 3), finding([setConf('spark.sql.adaptive.enabled', true)])]);
    expect(patch.properties).toEqual([{ key: 'spark.sql.adaptive.enabled', value: 'true' }]);
    expect(patch.alternatives).toEqual([{
      findingType: 'spill',
      stageId: 3,
      options: [
        { properties: [{ key: 'spark.sql.shuffle.partitions', value: '800', direction: 'increase' }, { key: 'spark.sql.adaptive.coalescePartitions.minPartitionNum', value: '800', direction: 'set' }], codeChanges: [] },
        { properties: [], codeChanges: ['repartition the input'] },
        { properties: [{ key: 'spark.executor.memory', value: null, direction: 'increase' }], codeChanges: [] },
      ],
    }]);
  });

  // Ten spilled stages each need their own partition count, so each stage is its own choice.
  it('keeps the same type\'s choices on different stages apart and names each stage', () => {
    const onStage = (/** @type {number} */ stageId, /** @type {number} */ partitions) => finding(
      alternatives([increaseConf('spark.sql.shuffle.partitions', partitions)], [increaseConf('spark.executor.memory')]), 'warning', 'spill', stageId);
    const patch = buildConfigPatch([onStage(3, 320), onStage(7, 320), onStage(9, 640)]);
    expect(patch.alternatives.map((c) => [c.stageId, c.options[0].properties[0].value])).toEqual([[3, '320'], [7, '320'], [9, '640']]);
    expect(patch.alternatives.map(patchChoiceSubject)).toEqual(['spill on stage 3', 'spill on stage 7', 'spill on stage 9']);
  });

  it('marks no alternatives when only one option is offered', () => {
    const patch = buildConfigPatch([finding(alternatives([], [increaseConf('spark.executor.memory', '8g')]))]);
    expect(patch.properties).toEqual([{ key: 'spark.executor.memory', value: '8g' }]);
    expect(patch.alternatives).toEqual([]);
  });
});

describe('renderConfigPatch', () => {
  const patch = {
    properties: [
      { key: 'spark.sql.shuffle.partitions', value: '800' },
      { key: 'spark.executor.memory', value: '8g' },
    ],
    withoutValue: [],
    conflicts: [],
    alternatives: [],
  };

  it('writes one --conf flag per property for spark-submit', () => {
    expect(renderConfigPatch(patch, 'spark-submit').text).toBe(
      '--conf spark.sql.shuffle.partitions=800 \\\n--conf spark.executor.memory=8g',
    );
  });

  it('quotes a spark-submit value that has shell characters', () => {
    const quoted = renderConfigPatch({ ...patch, properties: [{ key: 'spark.driver.extraJavaOptions', value: "-Dx='a b'" }] }, 'spark-submit');
    expect(quoted.text).toBe("--conf 'spark.driver.extraJavaOptions=-Dx='\\''a b'\\'''");
  });

  it('chains the properties under one --conf job argument for Glue and skips worker-sized ones', () => {
    const glue = renderConfigPatch(patch, 'glue');
    expect(JSON.parse(glue.text)).toEqual({ '--conf': 'spark.sql.shuffle.partitions=800' });
    expect(glue.skipped).toEqual([{ key: 'spark.executor.memory', reason: 'Glue sets it from the worker type and worker count' }]);
  });

  // Glue sizes executors from the worker type whether or not a finding computed a figure, so a
  // worker-sized property with no value gets the same reason; other properties without a value do not.
  it('skips a worker-sized Glue property that has no computed value, with the same reason', () => {
    const glue = renderConfigPatch({ ...patch, withoutValue: [{ key: 'spark.sql.shuffle.partitions', direction: 'increase' }, { key: 'spark.executor.instances', direction: 'decrease' }] }, 'glue');
    expect(glue.skipped).toEqual([
      { key: 'spark.executor.memory', reason: 'Glue sets it from the worker type and worker count' },
      { key: 'spark.executor.instances', reason: 'Glue sets it from the worker type and worker count' },
    ]);
    expect(renderConfigPatch({ ...patch, withoutValue: [{ key: 'spark.executor.instances', direction: 'decrease' }] }, 'spark-submit').skipped).toEqual([]);
  });

  it('skips a Glue value with whitespace', () => {
    const glue = renderConfigPatch({ ...patch, properties: [{ key: 'spark.driver.extraJavaOptions', value: '-Da -Db' }] }, 'glue');
    expect(glue.text).toBe('');
    expect(glue.skipped).toHaveLength(1);
  });

  it('writes sparkSubmitParameters and a spark-defaults classification for EMR Serverless', () => {
    expect(JSON.parse(renderConfigPatch(patch, 'emr-serverless').text)).toEqual({
      sparkSubmitParameters: '--conf spark.sql.shuffle.partitions=800 --conf spark.executor.memory=8g',
      applicationConfiguration: [{
        classification: 'spark-defaults',
        properties: { 'spark.sql.shuffle.partitions': '800', 'spark.executor.memory': '8g' },
      }],
    });
  });

  it('keeps a value with whitespace out of the EMR Serverless sparkSubmitParameters string only', () => {
    const javaOptions = { key: 'spark.driver.extraJavaOptions', value: '-Da -Db' };
    const emr = JSON.parse(renderConfigPatch({ ...patch, properties: [patch.properties[0], javaOptions] }, 'emr-serverless').text);
    expect(emr.sparkSubmitParameters).toBe('--conf spark.sql.shuffle.partitions=800');
    expect(emr.applicationConfiguration[0].properties['spark.driver.extraJavaOptions']).toBe('-Da -Db');
  });

  // Glue sizes executors from the worker type, so an option that changes executor instances or
  // cores cannot be applied there either, and the platforms with no such rule skip nothing.
  it('names the worker-sized properties of alternative options that Glue does not take', () => {
    /** @type {import('../src/config-patch-format.ts').ConfigPatch} */
    const withChoice = {
      ...patch,
      alternatives: [{
        findingType: 'spill', stageId: 3,
        options: [
          { properties: [{ key: 'spark.sql.shuffle.partitions', value: '320', direction: 'increase' }], codeChanges: [] },
          { properties: [{ key: 'spark.executor.cores', value: '2', direction: 'decrease' }], codeChanges: [] },
          { properties: [{ key: 'spark.executor.instances', value: null, direction: 'decrease' }], codeChanges: [] },
        ],
      }],
    };
    expect(renderConfigPatch(withChoice, 'glue').skippedInAlternatives).toEqual([
      { key: 'spark.executor.cores', reason: 'Glue sets it from the worker type and worker count' },
      { key: 'spark.executor.instances', reason: 'Glue sets it from the worker type and worker count' },
    ]);
    expect(renderConfigPatch(withChoice, 'spark-submit').skippedInAlternatives).toEqual([]);
    expect(renderConfigPatch(withChoice, 'emr-serverless').skippedInAlternatives).toEqual([]);
  });

  it('renders empty text when there is nothing to apply', () => {
    for (const platform of /** @type {const} */ (['spark-submit', 'glue', 'emr-serverless'])) {
      expect(renderConfigPatch({ properties: [], withoutValue: [], conflicts: [], alternatives: [] }, platform).text).toBe('');
    }
  });
});
