import { describe, it, expect, vi } from 'vitest';
import { findShsBaseline } from '../src/baseline-lookup.js';

const BASE_URL = 'http://history.example.test:18080/';

/** @param {string} id @param {string} name @param {string} start @param {boolean} [completed] @param {string} [attemptId] */
function app(id, name, start, completed = true, attemptId) {
  return { id, name, attempts: [{ ...(attemptId ? { attemptId } : {}), startTime: `${start}.000GMT`, completed, duration: 1000 }] };
}

/** @param {unknown[]} apps */
const serverListing = (apps) => ({ fetchImpl: vi.fn(async () => Response.json(apps)) });

const find = (/** @type {unknown[]} */ apps, appId = 'application_3') =>
  findShsBaseline({ shsBaseUrl: BASE_URL, appId }, serverListing(apps));

describe('findShsBaseline', () => {
  it('picks the most recent completed earlier application with the same name', async () => {
    const result = await find([
      app('application_3', 'nightly', '2026-03-03T00:00:00'),
      app('application_2', 'nightly', '2026-03-02T00:00:00'),
      app('application_1', 'nightly', '2026-03-01T00:00:00'),
      app('application_4', 'nightly', '2026-03-04T00:00:00'),
    ]);
    expect(result.baseline).toEqual({ shsBaseUrl: 'http://history.example.test:18080/', appId: 'application_2' });
    expect(result.reason).toBe('Baseline application_2: the most recent of 2 completed applications named "nightly" that started before 2026-03-03T00:00:00.000Z (it started 2026-03-02T00:00:00.000Z).');
  });

  it('keeps the attempt of the picked application', async () => {
    const result = await find([
      app('application_3', 'nightly', '2026-03-03T00:00:00'),
      app('application_2', 'nightly', '2026-03-02T00:00:00', true, '2'),
    ]);
    expect(result.baseline?.attemptId).toBe('2');
  });

  it('skips running applications and applications with another name', async () => {
    const result = await find([
      app('application_3', 'nightly', '2026-03-03T00:00:00'),
      app('application_2', 'nightly', '2026-03-02T00:00:00', false),
      app('application_1', 'Nightly', '2026-03-01T00:00:00'),
    ]);
    expect(result.baseline).toBeUndefined();
    expect(result.reason).toBe('No baseline: the History Server lists no completed application named "nightly" that started before 2026-03-03T00:00:00.000Z.');
  });

  it('says so when the run is not in the listing', async () => {
    const result = await find([app('application_2', 'nightly', '2026-03-02T00:00:00')]);
    expect(result.baseline).toBeUndefined();
    expect(result.reason).toContain('application_3 is not in the application list');
  });

  it('does not match applications that have no name', async () => {
    const result = await find([
      app('application_3', '', '2026-03-03T00:00:00'),
      app('application_2', '', '2026-03-02T00:00:00'),
    ]);
    expect(result.baseline).toBeUndefined();
    expect(result.reason).toContain('has no application name');
  });

  it('says so when the run has no start time', async () => {
    const result = await find([
      { id: 'application_3', name: 'nightly', attempts: [{ completed: true }] },
      app('application_2', 'nightly', '2026-03-02T00:00:00'),
    ]);
    expect(result.baseline).toBeUndefined();
    expect(result.reason).toContain('has no start time');
  });
});
