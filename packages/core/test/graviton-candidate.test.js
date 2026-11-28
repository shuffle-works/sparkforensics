import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzedRunFrom } from './fixtures/analyzed-run.js';
import { identifyRunPlatform } from '../src/run-platform.ts';

const dir = mkdtempSync(join(tmpdir(), 'graviton-candidate-'));
let counter = 0;

/**
 * Analyzes a minimal log whose environment update carries the given properties.
 * @param {Record<string, string>} spark @param {Record<string, string>} system
 */
async function findingsFor(spark, system) {
  const events = [
    { Event: 'SparkListenerLogStart', 'Spark Version': '3.5.0' },
    { Event: 'SparkListenerEnvironmentUpdate', 'Spark Properties': spark, 'System Properties': system },
    { Event: 'SparkListenerApplicationStart', 'App Name': 'synthetic', 'App ID': 'application_0000000000000_0001', Timestamp: 1760000000000, User: 'etl' },
    { Event: 'SparkListenerApplicationEnd', Timestamp: 1760000600000 },
  ];
  const path = join(dir, `log-${counter++}.ndjson`);
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const run = await analyzedRunFrom(path);
  return run.catalog.filter((f) => f.type === 'gravitonCandidate');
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
    ['a Databricks runtime before Python UDF support on Arm', databricks('14.3.x-scala2.12'), {}],
    ['a Databricks ML runtime before 15.4', databricks('15.2.x-cpu-ml-scala2.12'), {}],
    ['a Databricks GPU runtime', databricks('15.4.x-gpu-ml-scala2.12'), {}],
    ['Databricks on Azure', databricks('15.4.x-scala2.12', 'Azure'), {}],
    ['no platform', { 'spark.master': 'yarn' }, { 'os.arch': 'amd64' }],
  ])('stays silent for %s', async (_name, spark, system) => {
    expect(await findingsFor(spark, system)).toEqual([]);
  });
});
