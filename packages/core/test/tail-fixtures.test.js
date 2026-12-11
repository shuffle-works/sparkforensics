import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { analyzedRunFrom } from './fixtures/analyzed-run.js';
import { tailVerdict, DATA_TIE_MARGIN } from '../src/detectors/tail.ts';
import { present, firstOfType } from './fixtures/present.js';
import { recommendationParts } from '../src/finding-names.ts';

const synthetic = (/** @type {string} */ name) => fileURLToPath(new URL(`./fixtures/synthetic/${name}.ndjson`, import.meta.url));

// Each log is one shuffle-reading stage of 24 tasks, built by hand; see testing.md#test-fixtures.
describe('skew diagnosis through analyze() on hand-built logs', () => {
  it('names the join type when a left outer join over AQE cannot split the skewed side', async () => {
    const { catalog } = await analyzedRunFrom(synthetic('aqe-one-sided-join-skew'));
    const f = present(firstOfType(catalog, 'skew'));
    expect(f).toMatchObject({ cause: 'data', origin: 'shuffleJoin', aqeSkew: 'joinType' });
    expect(f.recommendation).toContain('only the left side of a LeftOuter join');
  });

  it('gives the key remedy for an RDD shuffle stage outside any SQL execution', async () => {
    const { catalog } = await analyzedRunFrom(synthetic('rdd-shuffle-skew'));
    const f = present(firstOfType(catalog, 'skew'));
    expect(f).toMatchObject({ cause: 'data', origin: 'other' });
    expect(f.aqeSkew).toBeUndefined();
    expect(f.recommendation).toContain('salt the key');
  });

  it('keeps the host cause and adds the join diagnosis when data is within the tie margin', async () => {
    const { catalog } = await analyzedRunFrom(synthetic('data-host-near-tie'));
    expect(firstOfType(catalog, 'skew')).toBeUndefined();
    const f = present(firstOfType(catalog, 'straggler'));
    expect(f).toMatchObject({ cause: 'host', host: 'host-3', origin: 'shuffleJoin', aqeSkew: 'belowThreshold' });
    expect(f.recommendation).toContain('host-3');
    expect(f.recommendation).toMatch(/Data volume is close behind at 48%/);
    // "What to try" shows the part after the split: both the host action and the data fix.
    const { measured, fix } = recommendationParts(f.recommendation ?? '');
    expect(measured).toContain('host-3');
    expect(fix).toContain('spark.speculation');
    expect(fix).toContain('lower the threshold');
  });
});

describe('tailVerdict near tie', () => {
  /** @param {number} dataMs @param {number} hostMs @param {number | null} [dataRatio] @param {number} [gcMs] */
  const verdict = (dataMs, hostMs, dataRatio = 3, gcMs = 0) => tailVerdict({
    tailAttribution: { tasks: 4, excessMs: 1000, dataMs, gcMs, fetchWaitMs: 0, hostMs, host: 'h', hostTasks: 4, dataRatio, cpuPct: null },
  }, 0.5);

  it('flags data within the margin of a leading host, and keeps the host cause', () => {
    expect(DATA_TIE_MARGIN).toBe(0.05);
    expect(verdict(480, 520)).toMatchObject({ cause: 'host', dataNearTie: true });
    expect(verdict(450, 500)).toMatchObject({ cause: 'host', dataNearTie: true });
  });
  it('flags data that leads the chosen cause while staying under the data share', () => {
    expect(verdict(450, 300, 3, 250)).toMatchObject({ cause: 'host', sharePct: 30, dataNearTie: true });
  });
  it('does not flag data past the margin', () => {
    expect(verdict(449, 500)).toMatchObject({ cause: 'host', dataNearTie: false });
  });
  it('does not flag it when the slow tasks read under twice the median data', () => {
    expect(verdict(480, 520, 1.5).dataNearTie).toBe(false);
  });
  it('is false when data wins outright', () => {
    expect(verdict(600, 400)).toMatchObject({ cause: 'data', dataNearTie: false });
  });
});
