import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRun } from '../src/cli/collect-run.ts';
import { resolveOrCreateRun, getStage, getFailedTasks, getSqlPlan } from '../src/mcp-tools.ts';
import { stageDetail, sqlPlanDetail, stageFailedTasks } from '../src/run-detail.ts';

const AQE_LOG = fileURLToPath(new URL('./fixtures/aqe-skew-spark-4.0.ndjson', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'sparkforensics-run-detail-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HOST = 'ip-10-1-2-3.ec2.internal';

// One stage of four tasks: two fail with an exception whose message names a path, one is lost with its
// executor, one succeeds on a retry.
function writeFailingLog() {
  const path = join(dir, 'failing');
  /** @param {number} index @param {Record<string, unknown>} reason */
  const failed = (index, reason) => JSON.stringify({
    Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
    'Task Info': { Index: index, 'Task ID': index, 'Launch Time': 0, 'Finish Time': 100, Failed: true, Host: HOST, 'Executor ID': '7' },
    'Task End Reason': reason, 'Task Metrics': {},
  });
  const exception = {
    Reason: 'ExceptionFailure', 'Class Name': 'java.io.FileNotFoundException', Description: '/warehouse/customers/part-0007 (No such file)',
    'Full Stack Trace': 'java.io.FileNotFoundException: /warehouse/customers/part-0007 (No such file)\n\tat com.example.Load.open(Load.scala:9)',
  };
  const lost = { Reason: 'ExecutorLostFailure', 'Executor ID': '7', 'Exit Caused By App': false, 'Loss Reason': `Container on ${HOST} was preempted` };
  const lines = [
    '{"Event":"SparkListenerApplicationStart","App ID":"app-1","App Name":"t","Timestamp":0}',
    '{"Event":"SparkListenerStageSubmitted","Stage Info":{"Stage ID":1,"Stage Name":"load","Number of Tasks":4,"Submission Time":0}}',
    failed(0, exception), failed(1, exception), failed(2, lost),
    JSON.stringify({
      Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
      'Task Info': { Index: 3, 'Task ID': 3, 'Launch Time': 0, 'Finish Time': 200, Host: HOST, 'Executor ID': '7' }, 'Task Metrics': {},
    }),
    '{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"load","Number of Tasks":4,"Completion Time":300}}',
    '{"Event":"SparkListenerApplicationEnd","Timestamp":300}',
  ];
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
}

describe('stageDetail', () => {
  it('reports the task quantiles of a stage that ran tasks', async () => {
    const { appModel } = await collectRun(AQE_LOG);
    const stage = [...appModel.stages.values()].find((s) => s.taskCount > 0);
    if (!stage) throw new Error('the fixture has no stage with tasks');
    const detail = stageDetail(appModel, stage.id);
    expect(detail.tasks.total).toBe(stage.taskCount);
    expect(detail.taskDurationMs.p50).toBeLessThanOrEqual(detail.taskDurationMs.p95);
    expect(detail.taskDurationMs.p95).toBeLessThanOrEqual(detail.taskDurationMs.max);
    expect(detail.sqlExecutionId).toBe(stage.sqlExecutionId);
  });

  it('names an unknown stage with stage-not-found', async () => {
    const { appModel } = await collectRun(AQE_LOG);
    expect(() => stageDetail(appModel, 9999)).toThrow(expect.objectContaining({ code: 'stage-not-found' }));
  });
});

describe('sqlPlanDetail', () => {
  it('caps the operator list and counts the operators it leaves out', async () => {
    const { appModel } = await collectRun(AQE_LOG);
    const all = sqlPlanDetail(appModel, 0, 200);
    expect(all.planAvailable).toBe(true);
    expect(all.nodesOmitted).toBe(0);
    expect(all.nodes[0].depth).toBe(0);
    const capped = sqlPlanDetail(appModel, 0, 5);
    expect(capped.nodes).toHaveLength(5);
    expect(capped.nodes.length + capped.nodesOmitted).toBe(all.nodes.length);
    expect(capped.stageIds).toEqual(all.stageIds);
  });

  it('names an unknown execution with sql-execution-not-found', async () => {
    const { appModel } = await collectRun(AQE_LOG);
    expect(() => sqlPlanDetail(appModel, 9999)).toThrow(expect.objectContaining({ code: 'sql-execution-not-found' }));
  });
});

describe('stageFailedTasks', () => {
  // Eight tasks of one stage fail, each with a different exception class, so the parser keeps eight
  // distinct groups. The documented get_failed_tasks contract returns at most five and counts the rest.
  it('returns at most five failure groups and counts the ones left out', async () => {
    const path = join(dir, 'many-failures');
    const tasks = Array.from({ length: 8 }, (_, i) => JSON.stringify({
      Event: 'SparkListenerTaskEnd', 'Stage ID': 1,
      'Task Info': { Index: i, 'Task ID': i, 'Launch Time': 0, 'Finish Time': 100, Failed: true, Host: HOST, 'Executor ID': '7' },
      'Task End Reason': { Reason: 'ExceptionFailure', 'Class Name': `com.example.Error${i}`, Description: `failure ${i}` },
      'Task Metrics': {},
    }));
    writeFileSync(path, `${[
      '{"Event":"SparkListenerApplicationStart","App ID":"app-1","App Name":"t","Timestamp":0}',
      '{"Event":"SparkListenerStageSubmitted","Stage Info":{"Stage ID":1,"Stage Name":"load","Number of Tasks":8,"Submission Time":0}}',
      ...tasks,
      '{"Event":"SparkListenerStageCompleted","Stage Info":{"Stage ID":1,"Stage Name":"load","Number of Tasks":8,"Completion Time":300}}',
      '{"Event":"SparkListenerApplicationEnd","Timestamp":300}',
    ].join('\n')}\n`);
    const { appModel } = await collectRun(path);
    const failures = stageFailedTasks(appModel, 1);
    expect(failures.failedTasks).toBe(8);
    expect(failures.failureGroups).toHaveLength(5);
    expect(failures.failureGroupsOmitted).toBe(3);
    expect(failures.retryFailureGroupsOmitted).toBe(0);
    expect(failures.retryExecutorLossesOmitted).toBe(0);
  });
});

describe('failed tasks through the cached run', () => {
  it('groups the failures of a stage by cause', async () => {
    const { runId } = await resolveOrCreateRun({ source: { path: writeFailingLog() } });
    const { failures } = getFailedTasks(runId, 1);
    expect(failures.failedTasks).toBe(3);
    expect(failures.failureGroups.map((g) => [g.reason, g.count])).toEqual([['ExceptionFailure', 2], ['ExecutorLostFailure', 1]]);
    expect(failures.failureGroups[0].message).toContain('/warehouse/customers/part-0007');
    expect(failures.failureGroupsOmitted).toBe(0);
    expect(failures.failedTaskSamples).toHaveLength(3);
    expect(getStage(runId, 1).stage.hosts[0].host).toBe(HOST);
  });

  it('pseudonymizes hosts and drops the failure message under redact', async () => {
    const { runId } = await resolveOrCreateRun({ source: { path: writeFailingLog() } });
    const { failures } = getFailedTasks(runId, 1, { redact: true });
    const text = JSON.stringify(failures);
    expect(text).not.toContain(HOST);
    expect(text).not.toContain('part-0007 (No such file)');
    expect(failures.failureGroups[0].message).toBe('[redacted]');
    expect(failures.failedTaskSamples.every((s) => s.host === 'host-1')).toBe(true);
    expect(JSON.stringify(getStage(runId, 1, { redact: true }))).not.toContain(HOST);
  });

  it('serves the SQL plan of the same cached run', async () => {
    const { runId } = await resolveOrCreateRun({ source: { path: AQE_LOG } });
    const { plan } = getSqlPlan(runId, 0, { maxNodes: 3 });
    expect(plan.nodes).toHaveLength(3);
  });
});
