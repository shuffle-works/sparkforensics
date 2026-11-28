# `get_failed_tasks`

Reference for the `get_failed_tasks` tool of the SparkForensics MCP server.

The failed tasks of one stage, with Spark's reason for them. Use it after
`diagnose_run` reports a failures finding, or after `get_stage` shows
`tasks.failed` above zero.

Parameters (`stageId` is required, and so is `runId` or `source`):

- `runId`, `source`: the run, as in [`diagnose_run`](./diagnose-run.md)
- `stageId`: `integer`, the Spark stage id
- `redact`: `boolean` (default `false`), pseudonymizes the app id, host
  names and user names, replaces each failure message with `[redacted]` and keeps only
  class names and frames in a stack excerpt. See [What `--redact` covers](../getting-started/ci-and-automation.md#what-redact-covers)

The result has `runId` and `failures`:

- `stageId`, `taskCount`, `failedTasks`, `stageFailureReason`
- `failureReasons`: Spark's end-reason tags with a count each
- `failureGroups`: the failed attempts grouped by cause, most frequent first, at most five. `failureGroupsOmitted` counts the rest. Each group has `count`, `reason`, `className`, `message`, `lossReason`, `exitCausedByApp` and a `stackExcerpt`.
- `failedTaskSamples`: at most 20 failed attempts, each with `taskId`, `attemptNumber`, `host`, `executorId`, `reason`, `lossReason`, peak execution memory, memory spill and shuffle write
- `retryFailureGroups`, `retryExecutorLosses`, `retryTaskSamples`: the same for attempts that a retry superseded, and the executor losses among them. The groups and losses stop at five each, and `retryFailureGroupsOmitted` and `retryExecutorLossesOmitted` count the rest

A stage the run does not hold fails with `stage-not-found`.

Example call:

```json
{ "name": "get_failed_tasks", "arguments": { "runId": "b8b2c1a4-...", "stageId": 1 } }
```

Example response (shortened):

```json
{
  "runId": "b8b2c1a4-...",
  "failures": {
    "stageId": 1,
    "taskCount": 4,
    "failedTasks": 3,
    "failureGroups": [
      {
        "count": 2,
        "reason": "ExceptionFailure",
        "className": "java.io.FileNotFoundException",
        "message": "/warehouse/part-0007 (No such file)",
        "lossReason": null,
        "stackExcerpt": "java.io.FileNotFoundException: /warehouse/part-0007 (No such file)\n\tat com.example.Load.open(Load.scala:9)"
      }
    ],
    "failureGroupsOmitted": 0,
    "failedTaskSamples": [{ "taskId": 0, "attemptNumber": 0, "host": "host-1", "executorId": "7", "reason": "ExceptionFailure" }]
  }
}
```
