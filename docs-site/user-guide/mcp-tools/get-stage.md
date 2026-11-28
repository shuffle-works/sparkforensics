# `get_stage`

Reference for the `get_stage` tool of the SparkForensics MCP server.

The raw detail of one stage of a run: its task quantiles, totals, stragglers and
busiest hosts. Use it after `diagnose_run` names a `stageId`.

Parameters (`stageId` is required, and so is `runId` or `source`):

- `runId`, `source`: the run, as in [`diagnose_run`](./diagnose-run.md)
- `stageId`: `integer`, the Spark stage id
- `redact`: `boolean` (default `false`), pseudonymizes the app id, host
  names and user names in the response. See [What `--redact` covers](../getting-started/ci-and-automation.md#what-redact-covers)

The result has `runId` and `stage`:

- `id`, `name`, `stageType`, `parentIds`, `submittedAt`, `completedAt`, `durationMs` (null while the stage has no completion time)
- `sqlExecutionId`: the SQL execution the stage belongs to, or null. Pass it to [`get_sql_plan`](./get-sql-plan.md).
- `stageFailureReason`, `stageAttempts`, `failedStageAttempts`
- `tasks`: `total`, `failed`, `speculative`, `wastedAttempts`, `peakConcurrent`
- `taskDurationMs`: `p50`, `p95`, `max` over the stage's tasks
- `shuffleReadBytes`, `memorySpillBytes`, `diskSpillBytes`: `total`, `p50`, `p95`, `max` per task
- `inputBytes`, `outputBytes`, `shuffleWriteBytes`, `executorRunTimeMs`, `gcTimeMs`, `gcPct`
- `stragglers`: `count`, `excessMs` and `longestNonStragglerMs`; `tailAttribution` says what made the slow tail slow, or is null when no task ran far over the median
- `hosts` and `executors`: the five with the most task time, each with `taskCount` and `totalDurationMs`; `hostsOmitted` and `executorsOmitted` count the rest
- `locality`: task counts by locality level

A stage the run does not hold fails with `stage-not-found`.

Example call:

```json
{ "name": "get_stage", "arguments": { "runId": "b8b2c1a4-...", "stageId": 4 } }
```

Example response (shortened):

```json
{
  "runId": "b8b2c1a4-...",
  "stage": {
    "id": 4,
    "name": "save at Job.scala:42",
    "sqlExecutionId": 0,
    "durationMs": 61200,
    "tasks": { "total": 200, "failed": 0, "speculative": 0, "wastedAttempts": 0, "peakConcurrent": 48 },
    "taskDurationMs": { "p50": 1900, "p95": 4100, "max": 58000 },
    "shuffleReadBytes": { "total": 8589934592, "p50": 33554432, "p95": 41943040, "max": 3221225472 },
    "stragglers": { "count": 1, "excessMs": 56100, "longestNonStragglerMs": 5700 },
    "hosts": [{ "host": "host-1", "taskCount": 12, "totalDurationMs": 98000 }],
    "hostsOmitted": 7
  }
}
```
