import { describe, it, expect, vi } from 'vitest';
import { main } from '../bin/sparkforensics-analyze.mjs';
import { zipSync, strToU8 } from '@sparkforensics/core/export';
import { parseEnvelope } from './envelope-helpers.js';

// Synthetic single-stage log whose last of ten tasks takes `slowMs`.
/** @param {{ slowMs: number, appId: string }} options */
function log({ slowMs, appId }) {
  const task = (/** @type {number} */ id, /** @type {number} */ ms) => JSON.stringify({
    Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
    'Task Info': { 'Task ID': id, 'Launch Time': 0, 'Finish Time': ms, Failed: false, Killed: false, Speculative: false },
    'Task Metrics': { 'Executor Run Time': ms, 'JVM GC Time': 0, 'Memory Bytes Spilled': 0, 'Disk Bytes Spilled': 0 },
  });
  const lines = [
    `{"Event":"SparkListenerApplicationStart","App ID":"${appId}","App Name":"nightly","Timestamp":0}`,
    '{"Event":"SparkListenerStageSubmitted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10}}',
  ];
  for (let i = 0; i < 9; i++) lines.push(task(i, 100));
  lines.push(task(9, slowMs));
  lines.push(`{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"s1","Number of Tasks":10,"Completion Time":${slowMs}}}`);
  lines.push(`{"Event":"SparkListenerApplicationEnd","Timestamp":${slowMs}}`);
  return `${lines.join('\n')}\n`;
}

const OLD_ID = 'application_0000000000000_0001';
const PREVIOUS_ID = 'application_0000000000000_0002';
const RUN_ID = 'application_0000000000000_0003';
const LONE_ID = 'application_0000000000000_0004';
const BASE_URL = 'http://history.example.test:18080';

const listing = [
  { id: OLD_ID, name: 'nightly', attempts: [{ startTime: '2026-03-01T00:00:00.000GMT', completed: true }] },
  { id: PREVIOUS_ID, name: 'nightly', attempts: [{ startTime: '2026-03-02T00:00:00.000GMT', completed: true }] },
  { id: RUN_ID, name: 'nightly', attempts: [{ startTime: '2026-03-03T00:00:00.000GMT', completed: true }] },
  { id: LONE_ID, name: 'weekly', attempts: [{ startTime: '2026-03-03T00:00:00.000GMT', completed: true }] },
];
/** @type {Record<string, string>} */
const logs = {
  [PREVIOUS_ID]: log({ slowMs: 2000, appId: PREVIOUS_ID }),
  [RUN_ID]: log({ slowMs: 4000, appId: RUN_ID }),
  [LONE_ID]: log({ slowMs: 4000, appId: LONE_ID }),
};

function fakeShs() {
  /** @type {string[]} */
  const requested = [];
  const fetchImpl = vi.fn(async (/** @type {string | URL | Request} */ url) => {
    requested.push(String(url));
    const { pathname } = new URL(String(url));
    if (pathname === '/api/v1/applications') return Response.json(listing);
    const [, , , , appId] = pathname.split('/');
    return logs[appId] ? new Response(zipSync({ eventlog: strToU8(logs[appId]) })) : new Response(null, { status: 404 });
  });
  return { fetchImpl, requested };
}

/** @param {string[]} argv @param {{ fetchImpl?: typeof fetch }} [options] */
async function run(argv, options) {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(argv, options);
    return {
      status: process.exitCode,
      stdout: out.mock.calls.map(([c]) => c).join(''),
      stderr: err.mock.calls.map(([c]) => c).join(''),
    };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previous;
  }
}

const autoBaseline = (/** @type {string} */ appId, /** @type {string[]} */ ...extra) => ['--shs-base-url', BASE_URL, '--app-id', appId, '--auto-baseline', ...extra];

describe('--auto-baseline', () => {
  it('compares the run against the most recent earlier run of the same job and names it', async () => {
    const { fetchImpl, requested } = fakeShs();
    const { status, stdout, stderr } = await run(autoBaseline(RUN_ID), { fetchImpl });
    expect(status).toBe(0);
    expect(requested).toContain(`${BASE_URL}/api/v1/applications/${PREVIOUS_ID}/logs`);
    expect(requested.some((url) => url.includes(OLD_ID))).toBe(false);
    expect(stderr).toContain(`Baseline ${PREVIOUS_ID}: the most recent of 2 completed applications named "nightly"`);
    const envelope = parseEnvelope(stdout);
    expect(envelope.baselineSelection).toMatchObject({ baseline: { appId: PREVIOUS_ID } });
    expect(envelope.comparison?.metrics.find((m) => m.key === 'wallClock')).toMatchObject({ delta: 2000 });
  });

  it('analyzes the run alone and says why when no earlier run of the job exists', async () => {
    const { fetchImpl } = fakeShs();
    const { status, stdout, stderr } = await run(autoBaseline(LONE_ID), { fetchImpl });
    expect(status).toBe(0);
    expect(stderr).toContain('No baseline: the History Server lists no completed application named "weekly"');
    expect(stderr).toContain('Analyzing the run alone.');
    const envelope = parseEnvelope(stdout);
    expect(envelope.comparison).toBeUndefined();
    expect(envelope.baselineSelection?.baseline).toBeUndefined();
  });

  it.each([
    ['a baseline is found', RUN_ID, true],
    ['no baseline fits', LONE_ID, false],
  ])('with --redact names no app id, job name, start time or server when %s', async (_label, appId, found) => {
    const { fetchImpl } = fakeShs();
    const { status, stdout, stderr } = await run(autoBaseline(appId, '--redact'), { fetchImpl });
    expect(status).toBe(0);
    for (const secret of [OLD_ID, PREVIOUS_ID, RUN_ID, LONE_ID, '"nightly"', '"weekly"', '2026-03', 'history.example.test']) {
      expect(stdout).not.toContain(secret);
      expect(stderr).not.toContain(secret);
    }
    const envelope = parseEnvelope(stdout);
    expect(envelope.baselineSelection?.baseline !== undefined).toBe(found);
    expect(envelope.comparison !== undefined).toBe(found);
  });

  it('still writes the run alone, and exits 5, when a flag that requires a baseline has none to use', async () => {
    const { fetchImpl } = fakeShs();
    const { status, stdout, stderr } = await run(autoBaseline(LONE_ID, '--max-regression-pct', '10'), { fetchImpl });
    expect(status).toBe(5);
    expect(stderr).toContain('No baseline: the History Server lists no completed application named "weekly"');
    const envelope = parseEnvelope(stdout);
    expect(envelope.run.summary.app.id).toBe(LONE_ID);
    expect(envelope.comparison).toBeUndefined();
    expect(envelope.baselineSelection?.baseline).toBeUndefined();
  });

  it('applies a regression budget to the baseline it found', async () => {
    const { fetchImpl } = fakeShs();
    const { status } = await run(autoBaseline(RUN_ID, '--max-regression-pct', '10'), { fetchImpl });
    expect(status).toBe(1);
  });

  it.each([
    ['without --shs-base-url', ['--auto-baseline', '/tmp/x'], /--auto-baseline requires --shs-base-url and exactly one --app-id/],
    ['with several --app-id values', [...autoBaseline(RUN_ID), '--app-id', LONE_ID], /exactly one --app-id/],
    ['with --baseline', [...autoBaseline(RUN_ID), '--baseline', '/tmp/x'], /cannot be combined with --baseline/],
    ['with --baseline-shs-base-url', [...autoBaseline(RUN_ID), '--baseline-shs-base-url', BASE_URL, '--baseline-app-id', OLD_ID], /cannot be combined with --baseline/],
  ])('exits 2 before any fetch %s', async (_label, argv, message) => {
    const { fetchImpl } = fakeShs();
    const { status, stderr } = await run(argv, { fetchImpl });
    expect(status).toBe(2);
    expect(stderr).toMatch(message);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('exits 4 when the History Server cannot be listed', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 500 }));
    const { status } = await run(autoBaseline(RUN_ID), { fetchImpl });
    expect(status).toBe(4);
  });
});
