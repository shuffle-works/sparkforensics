import { describe, it, expect } from 'vitest';
import { buildConfigPatch } from '../src/config-patch.ts';
import { renderConfigPatch } from '../src/config-patch-format.ts';
import { increaseConf, decreaseConf, setConf, codeFix } from '../src/remediation.ts';

/** @typedef {import('../src/types.ts').Finding} Finding */

/**
 * A finding that carries only what the patch reads.
 * @param {import('../src/finding-types.ts').Remediation[]} remediation
 * @param {'critical' | 'warning' | 'info'} impactBand
 * @returns {Finding}
 */
const finding = (remediation, impactBand = 'warning') => /** @type {Finding} */ (/** @type {unknown} */ ({ type: 'spill', impactBand, remediation }));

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

  it('lists a property with no suggested value instead of inventing one', () => {
    const patch = buildConfigPatch([finding([decreaseConf('spark.executor.instances')])]);
    expect(patch.properties).toEqual([]);
    expect(patch.withoutValue).toEqual(['spark.executor.instances']);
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
    expect(buildConfigPatch([finding([])])).toEqual({ properties: [], withoutValue: [], conflicts: [] });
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

  it('renders empty text when there is nothing to apply', () => {
    for (const platform of /** @type {const} */ (['spark-submit', 'glue', 'emr-serverless'])) {
      expect(renderConfigPatch({ properties: [], withoutValue: [], conflicts: [] }, platform).text).toBe('');
    }
  });
});
