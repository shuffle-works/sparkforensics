// Raw detail of one stage, one stage's failed tasks and one SQL plan, read from the parsed model. The
// MCP drill-down tools return these after diagnose_run has pointed at a stage or an execution. Every
// list is capped and the cut is counted, so a result stays small on a run with thousands of tasks.

import { cacheFor, runFindings, type ReportCache } from './analyzed-run.ts';
import type { ThresholdOverrides } from './detectors.ts';
import { mcpError } from './mcp-error.ts';
import { parseOperatorDetail } from './plan-node-detail.ts';
import { summarizePlanTree } from './plan-summary.ts';
import { walkPlanTree } from './plan-tree-walk.ts';
import { redactRunModel } from './redact.ts';
import { stageIdsForSqlExec } from './sql-stages.ts';
import type { AppModel, PlanNode, TailAttribution } from './types.ts';
import type { StageFailureReason, StageLocalityStat } from './stage-quantiles.ts';
import type { FailedTaskSample } from './event-handlers.ts';
import { MAX_FAILURE_GROUPS, type ExecutorLossGroup, type TaskFailureGroup } from './task-failure.ts';

const MAX_LISTED_HOSTS = 5;
const MAX_PLAN_SCANS = 20;
const MAX_SCAN_FILTERS = 5;
const MAX_TEXT_CHARS = 300;
export const DEFAULT_PLAN_NODES = 60;
export const MAX_PLAN_NODES = 200;
const MAX_NODE_METRICS = 6;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

const redactedModels: ReportCache<AppModel> = new WeakMap();

/** The model a drill-down reads: the run as parsed, or with every identifier pseudonymized. */
export function detailModel(appModel: AppModel, redact: boolean | undefined, thresholds: ThresholdOverrides | undefined): AppModel {
  if (!redact) return appModel;
  const cache = cacheFor(redactedModels, thresholds);
  let model = cache.get(appModel);
  if (!model) {
    const { catalog, config } = runFindings(appModel, thresholds);
    model = redactRunModel(appModel, catalog, config).appModel;
    cache.set(appModel, model);
  }
  return model;
}

interface Spread { total: number; p50: number; p95: number; max: number }
const spread = (total: number, p50: number, p95: number, max: number): Spread => ({ total, p50, p95, max });

export interface StageDetail {
  id: number; name: string; stageType: 'REDUCE' | 'MAP'; sqlExecutionId: number | null; parentIds: number[];
  submittedAt: number; completedAt: number; durationMs: number | null;
  stageFailureReason: string | null; stageAttempts: number; failedStageAttempts: number;
  tasks: { total: number; failed: number; speculative: number; wastedAttempts: number; peakConcurrent: number };
  taskDurationMs: Omit<Spread, 'total'>;
  shuffleReadBytes: Spread; memorySpillBytes: Spread; diskSpillBytes: Spread;
  inputBytes: number; outputBytes: number; shuffleWriteBytes: number;
  executorRunTimeMs: number; gcTimeMs: number; gcPct: number;
  stragglers: { count: number; excessMs: number; longestNonStragglerMs: number };
  tailAttribution: TailAttribution | null;
  hosts: Array<{ host: string; taskCount: number; totalDurationMs: number }>; hostsOmitted: number;
  executors: Array<{ executorId: string; taskCount: number; totalDurationMs: number }>; executorsOmitted: number;
  locality: StageLocalityStat[];
}

function stageOf(model: AppModel, stageId: number) {
  const stage = model.stages.get(stageId);
  if (!stage) throw mcpError('stage-not-found', `No stage ${stageId} in this run.`);
  return stage;
}

const byDurationDesc = <T extends { totalDuration: number }>(rows: T[]) => [...rows].sort((a, b) => b.totalDuration - a.totalDuration);

/** One stage: its task-duration, shuffle-read and spill quantiles (P50, P95, max over its tasks), totals,
 * stragglers and busiest hosts and executors. */
export function stageDetail(model: AppModel, stageId: number): StageDetail {
  const s = stageOf(model, stageId);
  const hosts = byDurationDesc(s.hostStats);
  const executors = byDurationDesc(s.executorStats);
  return {
    id: s.id, name: s.name, stageType: s.stageType, sqlExecutionId: s.sqlExecutionId, parentIds: s.parentIds,
    submittedAt: s.submittedAt, completedAt: s.completedAt,
    durationMs: s.completedAt > s.submittedAt ? s.completedAt - s.submittedAt : null,
    stageFailureReason: s.stageFailureReason, stageAttempts: s.stageAttempts, failedStageAttempts: s.failedStageAttempts,
    tasks: { total: s.taskCount, failed: s.failedTasks, speculative: s.speculativeTasks, wastedAttempts: s.wastedAttempts, peakConcurrent: s.peakConcurrentTasks },
    taskDurationMs: { p50: s.taskDurationP50, p95: s.taskDurationP95, max: s.taskDurationMax },
    shuffleReadBytes: spread(s.shuffleReadBytes, s.shuffleReadP50, s.shuffleReadP95, s.shuffleReadMax),
    memorySpillBytes: spread(s.memoryBytesSpilled, s.spillMemP50, s.spillMemP95, s.spillMemMax),
    diskSpillBytes: spread(s.diskBytesSpilled, s.spillDiskP50, s.spillDiskP95, s.spillDiskMax),
    inputBytes: s.inputBytes, outputBytes: s.outputBytes, shuffleWriteBytes: s.shuffleWriteBytes,
    executorRunTimeMs: s.executorRunTime, gcTimeMs: s.jvmGCTime, gcPct: s.gcPct,
    stragglers: { count: s.stragglerCount, excessMs: s.stragglerExcessMs, longestNonStragglerMs: s.longestNonStragglerMs },
    tailAttribution: s.tailAttribution ?? null,
    hosts: hosts.slice(0, MAX_LISTED_HOSTS).map((h) => ({ host: h.host, taskCount: h.taskCount, totalDurationMs: h.totalDuration })),
    hostsOmitted: Math.max(0, hosts.length - MAX_LISTED_HOSTS),
    executors: executors.slice(0, MAX_LISTED_HOSTS).map((e) => ({ executorId: e.executorId, taskCount: e.taskCount, totalDurationMs: e.totalDuration })),
    executorsOmitted: Math.max(0, executors.length - MAX_LISTED_HOSTS),
    locality: s.localityStats,
  };
}

export interface StageFailedTasks {
  stageId: number; taskCount: number; failedTasks: number; stageFailureReason: string | null;
  failureReasons: StageFailureReason[];
  /** The stage's failed attempts grouped by cause, most frequent first. */
  failureGroups: TaskFailureGroup[]; failureGroupsOmitted: number;
  /** A sample of the failed attempts, with the host and executor each ran on. */
  failedTaskSamples: FailedTaskSample[];
  /** Failures of attempts a retry superseded, and the executor losses among them. */
  retryFailureGroups: TaskFailureGroup[]; retryFailureGroupsOmitted: number;
  retryExecutorLosses: ExecutorLossGroup[]; retryExecutorLossesOmitted: number;
  retryTaskSamples: FailedTaskSample[];
}

const omitted = (rows: unknown[]) => Math.max(0, rows.length - MAX_FAILURE_GROUPS);

/** The failed tasks of one stage, with Spark's reason for each group. The parser bounds the samples;
 * the groups and executor losses are cut to the most frequent few here, with the rest counted. */
export function stageFailedTasks(model: AppModel, stageId: number): StageFailedTasks {
  const s = stageOf(model, stageId);
  return {
    stageId: s.id, taskCount: s.taskCount, failedTasks: s.failedTasks, stageFailureReason: s.stageFailureReason,
    failureReasons: s.failureReasons,
    failureGroups: s.failureGroups.slice(0, MAX_FAILURE_GROUPS), failureGroupsOmitted: omitted(s.failureGroups),
    failedTaskSamples: s.failedTaskSamples,
    retryFailureGroups: s.retryFailureGroups.slice(0, MAX_FAILURE_GROUPS), retryFailureGroupsOmitted: omitted(s.retryFailureGroups),
    retryExecutorLosses: s.retryExecutorLosses.slice(0, MAX_FAILURE_GROUPS), retryExecutorLossesOmitted: omitted(s.retryExecutorLosses),
    retryTaskSamples: s.retryTaskSamples,
  };
}

export interface PlanNodeRow {
  id: string | null; depth: number; name: string; detail: string;
  stageIds: number[]; metrics: Array<{ name: string; value: number }>;
}

export interface SqlPlanDetail {
  executionId: number; description: string | null;
  startTime: number | null; endTime: number | null; durationMs: number | null;
  stageIds: number[]; hadAdaptiveUpdate: boolean;
  /** False when the log holds no plan for the execution: the lists below are then empty. */
  planAvailable: boolean;
  nodes: PlanNodeRow[]; nodesOmitted: number;
  scans: Array<{ path: string; format: string; columnCount: number; pushedFilters: string[]; pushedFiltersOmitted: number }>;
  scansOmitted: number;
  warnings: Array<{ type: string; detail: string }>;
}

function nodeRow(node: PlanNode, depth: number): PlanNodeRow {
  return {
    id: node.id ?? null, depth, name: node.name,
    detail: clip(parseOperatorDetail(node.name, node.detail ?? ''), MAX_TEXT_CHARS),
    stageIds: node.stageIds ?? [],
    metrics: (node.metrics ?? []).slice(0, MAX_NODE_METRICS).map(({ name, value }) => ({ name, value })),
  };
}

/** One SQL execution: its plan as an operator list in plan order (depth gives the tree), the scans with
 * their pushed filters, and the plan warnings. At most `maxNodes` operators, with the rest counted. */
export function sqlPlanDetail(model: AppModel, executionId: number, maxNodes = DEFAULT_PLAN_NODES): SqlPlanDetail {
  const exec = model.sql.get(executionId);
  if (!exec) throw mcpError('sql-execution-not-found', `No SQL execution ${executionId} in this run.`);
  const planTree = exec.planTree ?? null;
  const nodes: PlanNodeRow[] = [];
  let total = 0;
  const depths = new Map<PlanNode, number>();
  walkPlanTree(planTree, (node, parent) => {
    const depth = parent ? (depths.get(parent) ?? 0) + 1 : 0;
    depths.set(node, depth);
    total++;
    if (nodes.length < maxNodes) nodes.push(nodeRow(node, depth));
  }, { dedupe: true });
  const summary = summarizePlanTree(planTree);
  return {
    executionId, description: exec.description == null ? null : clip(exec.description, MAX_TEXT_CHARS),
    startTime: exec.startTime ?? null, endTime: exec.endTime ?? null,
    // A SQL execution's own clock, not the application's.
    // ast-grep-ignore: no-app-timing-outside-run-timing
    durationMs: exec.startTime != null && exec.endTime != null ? exec.endTime - exec.startTime : null,
    stageIds: stageIdsForSqlExec(executionId, model.stages), hadAdaptiveUpdate: exec.hadAdaptiveUpdate === true,
    planAvailable: planTree !== null,
    nodes, nodesOmitted: total - nodes.length,
    scans: summary.scans.slice(0, MAX_PLAN_SCANS).map((scan) => ({
      path: clip(scan.path, MAX_TEXT_CHARS), format: scan.format, columnCount: scan.projectedColumns.length,
      pushedFilters: scan.pushedFilters.slice(0, MAX_SCAN_FILTERS).map((f) => clip(f, MAX_TEXT_CHARS)),
      pushedFiltersOmitted: Math.max(0, scan.pushedFilters.length - MAX_SCAN_FILTERS),
    })),
    scansOmitted: Math.max(0, summary.scans.length - MAX_PLAN_SCANS),
    warnings: summary.warnings,
  };
}
