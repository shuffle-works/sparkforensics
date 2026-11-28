import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzedRunFrom } from './fixtures/analyzed-run.js';
import { identifyRunPlatform } from '../src/run-platform.ts';

const dir = mkdtempSync(join(tmpdir(), 'platform-findings-'));
let counter = 0;

/**
 * Analyzes a minimal log whose environment update carries the given properties.
 * @param {Record<string, string>} spark @param {Record<string, string>} system
 * @param {string} [type] @param {number} [startTime]
 */
async function findingsFor(spark, system, type = 'gravitonCandidate', startTime = 1760000000000) {
  const events = [
    { Event: 'SparkListenerLogStart', 'Spark Version': '3.5.0' },
    { Event: 'SparkListenerEnvironmentUpdate', 'Spark Properties': spark, 'System Properties': system },
    { Event: 'SparkListenerApplicationStart', 'App Name': 'synthetic', 'App ID': 'application_0000000000000_0001', Timestamp: startTime, User: 'etl' },
    { Event: 'SparkListenerApplicationEnd', Timestamp: startTime + 600000 },
  ];
  const path = join(dir, `log-${counter++}.ndjson`);
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const run = await analyzedRunFrom(path);
  return run.catalog.filter((f) => f.type === type);
}

/** @param {string} runtime @param {string} [provider] */
const databricks = (runtime, provider = 'AWS') => ({
  'spark.databricks.clusterUsageTags.cloudProvider': provider,
  'spark.databricks.clusterUsageTags.sparkVersion': runtime,
});

describe('identifyRunPlatform', () => {
  it('reads an EMR release label and architecture', () => {
    expect(identifyRunPlatform({}, { EMR_RELEASE_LABEL: 'emr-6.13.0', 'os.arch': 'amd64' })).toMatchObject({
      id: 'emr', arch: 'x86_64', runtime: 'emr-6.13.0', major: 6, minor: 13, gpu: false,
    });
  });
  it('reads a Databricks Photon Arm runtime', () => {
    expect(identifyRunPlatform(databricks('13.3.x-aarch64-photon-scala2.12'), {})).toMatchObject({
      id: 'databricks', arch: 'aarch64', runtime: '13.3', ml: false, gpu: false,
    });
  });
  it('takes the Databricks architecture from os.arch over the runtime string', () => {
    expect(identifyRunPlatform(databricks('15.4.x-photon-scala2.12'), { 'os.arch': 'aarch64' })).toMatchObject({
      id: 'databricks', arch: 'aarch64',
    });
  });
  it('identifies nothing without the vendor properties', () => {
    expect(identifyRunPlatform({ 'spark.master': 'yarn' }, { 'os.arch': 'amd64' })).toBeNull();
  });
  it('identifies nothing for an EMR label with an unknown architecture', () => {
    expect(identifyRunPlatform({}, { EMR_RELEASE_LABEL: 'emr-6.13.0', 'os.arch': 'riscv64' })).toBeNull();
  });
  it('identifies nothing for Databricks outside AWS', () => {
    expect(identifyRunPlatform(databricks('15.4.x-scala2.12', 'Azure'), {})).toBeNull();
  });
});

describe('gravitonCandidate', () => {
  it('fires on the hand-made EMR x86_64 log', async () => {
    const run = await analyzedRunFrom(fileURLToPath(new URL('./fixtures/synthetic/emr-x86-64.ndjson', import.meta.url)));
    const [finding, ...rest] = run.catalog.filter((f) => f.type === 'gravitonCandidate');
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      platform: 'emr', runtime: 'emr-6.13.0', valueText: 'x86_64', impactBand: 'info', confidence: 'low',
    });
    expect(finding.recommendation).toContain('Amazon EMR emr-6.13.0');
  });

  it('fires on a Databricks AWS x86_64 runtime that supports Arm', async () => {
    const [finding] = await findingsFor(databricks('15.4.x-photon-scala2.12'), {});
    expect(finding).toMatchObject({ platform: 'databricks', runtime: '15.4', valueText: 'x86_64' });
  });

  it.each([
    ['an Arm driver on EMR', {}, { EMR_RELEASE_LABEL: 'emr-7.1.0', 'os.arch': 'aarch64' }],
    ['an EMR release before Arm support', {}, { EMR_RELEASE_LABEL: 'emr-5.29.0', 'os.arch': 'amd64' }],
    ['EMR with GPU executors', { 'spark.executor.resource.gpu.amount': '1' }, { EMR_RELEASE_LABEL: 'emr-6.13.0', 'os.arch': 'amd64' }],
    ['EMR with the RAPIDS plugin', { 'spark.plugins': 'com.nvidia.spark.SQLPlugin' }, { EMR_RELEASE_LABEL: 'emr-6.13.0', 'os.arch': 'amd64' }],
    ['a Databricks Arm runtime', databricks('15.4.x-aarch64-scala2.12'), {}],
    ['a Databricks Arm driver with a plain runtime string', databricks('15.4.x-photon-scala2.12'), { 'os.arch': 'aarch64' }],
    ['a Databricks runtime before Python UDF support on Arm', databricks('14.3.x-scala2.12'), {}],
    ['a Databricks ML runtime before 15.4', databricks('15.2.x-cpu-ml-scala2.12'), {}],
    ['a Databricks GPU runtime', databricks('15.4.x-gpu-ml-scala2.12'), {}],
    ['Databricks on Azure', databricks('15.4.x-scala2.12', 'Azure'), {}],
    ['no platform', { 'spark.master': 'yarn' }, { 'os.arch': 'amd64' }],
  ])('stays silent for %s', async (_name, spark, system) => {
    expect(await findingsFor(spark, system)).toEqual([]);
  });
});

// Expected dates come from the vendors' lifecycle pages, not from platform-support.ts:
// EMR 6.5 "End of support start date" September 1, 2026 and 7.13 April 21, 2028
// (docs.aws.amazon.com/emr/latest/ReleaseGuide/emr-standard-support.html); Databricks Runtime 12.2 LTS
// end-of-support Mar 1, 2026 (docs.databricks.com/aws/en/release-notes/runtime/eos). That eos page's
// oldest row is 10.5 and it gives 10.4 LTS and earlier no date, only "Databricks Runtime 10.4 LTS and
// earlier have reached end-of-life" as read on 2026-11-28, so that day bounds 10.4 and 9.1 LTS.
describe('unsupportedRuntime', () => {
  /** @param {string} label */
  const emr = (label) => ({ EMR_RELEASE_LABEL: label, 'os.arch': 'amd64' });
  /** @param {string} iso */
  const at = (iso) => Date.parse(iso);

  it('fires on the hand-made Databricks 12.2 log from after its end of support', async () => {
    const run = await analyzedRunFrom(fileURLToPath(new URL('./fixtures/synthetic/databricks-unsupported-runtime.ndjson', import.meta.url)));
    const [finding, ...rest] = run.catalog.filter((f) => f.type === 'unsupportedRuntime');
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ platform: 'databricks', runtime: '12.2', valueText: '2026-03-01', impactBand: 'info' });
    expect(finding.recommendation).toContain('Databricks Runtime 12.2 on AWS left vendor support on 2026-03-01');
  });

  it('fires on an EMR release from its end-of-support day', async () => {
    const [finding] = await findingsFor({}, emr('emr-6.5.0'), 'unsupportedRuntime', at('2026-09-01T00:00:00Z'));
    expect(finding).toMatchObject({ platform: 'emr', runtime: 'emr-6.5.0', valueText: '2026-09-01' });
  });

  it.each([
    ['10.4 LTS', '10.4.x-scala2.12', '10.4'],
    ['9.1 LTS', '9.1.x-scala2.12', '9.1'],
  ])('fires on Databricks %s from the day the eos page confirmed end of life', async (_name, sparkVersion, runtime) => {
    const [finding] = await findingsFor(databricks(sparkVersion), {}, 'unsupportedRuntime', at('2026-11-28T00:00:00Z'));
    expect(finding).toMatchObject({ platform: 'databricks', runtime, valueText: '2026-11-28' });
    expect(finding.recommendation).toContain(`confirmed by 2026-11-28 that Databricks Runtime ${runtime} on AWS had reached end of life`);
  });

  it.each([
    ['a Databricks run the day before end of support', databricks('12.2.x-scala2.12'), {}, at('2026-02-28T23:00:00Z')],
    ['an EMR run before end of support', {}, emr('emr-6.5.0'), at('2026-08-31T12:00:00Z')],
    ['a supported EMR release', {}, emr('emr-7.13.0'), at('2026-11-28T00:00:00Z')],
    ['an EMR release newer than the table', {}, emr('emr-7.15.0'), at('2030-01-01T00:00:00Z')],
    ['Databricks 10.4 LTS before the eos page confirmed end of life', databricks('10.4.x-scala2.12'), {}, at('2026-11-27T23:00:00Z')],
    ['Databricks on Azure', databricks('12.2.x-scala2.12', 'Azure'), {}, at('2030-01-01T00:00:00Z')],
    ['no platform', { 'spark.master': 'yarn' }, { 'os.arch': 'amd64' }, at('2030-01-01T00:00:00Z')],
  ])('stays silent for %s', async (_name, spark, system, startTime) => {
    expect(await findingsFor(spark, system, 'unsupportedRuntime', startTime)).toEqual([]);
  });
});
