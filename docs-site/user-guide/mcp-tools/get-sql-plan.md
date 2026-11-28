# `get_sql_plan`

Reference for the `get_sql_plan` tool of the SparkForensics MCP server.

One SQL execution of a run, as a bounded list of plan operators. Take the
`executionId` from the `sqlExecutionId` of [`get_stage`](./get-stage.md).

Parameters (`executionId` is required, and so is `runId` or `source`):

- `runId`, `source`: the run, as in [`diagnose_run`](./diagnose-run.md)
- `executionId`: `integer`, the SQL execution id
- `maxNodes`: `integer` from 1 to 200 (default 60), the most operators to list
- `redact`: `boolean` (default `false`), pseudonymizes the app id, host
  names and user names in the response. See [What `--redact` covers](../getting-started/ci-and-automation.md#what-redact-covers)

The result has `runId` and `plan`:

- `executionId`, `description`, `startTime`, `endTime`, `durationMs`, `hadAdaptiveUpdate`
- `stageIds`: the stages that ran for the execution
- `planAvailable`: `false` when the log holds no plan for the execution, and the lists below are then empty
- `nodes`: the operators in plan order, at most `maxNodes`. Each has `id`, `depth` (the tree level, 0 for the root), `name`, a short `detail` (join type and key, exchange partitioning, sort keys), its `stageIds` and its first six `metrics`. `nodesOmitted` counts the operators left out.
- `scans`: up to 20 scans with `path`, `format`, `columnCount` and up to five `pushedFilters`; `scansOmitted` and `pushedFiltersOmitted` count the rest
- `warnings`: plan patterns worth a look, such as a cross join

An execution the run does not hold fails with `sql-execution-not-found`.

Example call:

```json
{ "name": "get_sql_plan", "arguments": { "runId": "b8b2c1a4-...", "executionId": 0, "maxNodes": 20 } }
```

Example response (shortened):

```json
{
  "runId": "b8b2c1a4-...",
  "plan": {
    "executionId": 0,
    "stageIds": [0, 1, 4],
    "planAvailable": true,
    "nodes": [
      { "id": "e0:n29", "depth": 0, "name": "AdaptiveSparkPlan", "detail": "", "stageIds": [], "metrics": [] },
      { "id": "e0:n18", "depth": 4, "name": "SortMergeJoin", "detail": "id  Inner", "stageIds": [4], "metrics": [{ "name": "number of output rows", "value": 1000000 }] }
    ],
    "nodesOmitted": 28,
    "scans": [],
    "scansOmitted": 0,
    "warnings": []
  }
}
```
