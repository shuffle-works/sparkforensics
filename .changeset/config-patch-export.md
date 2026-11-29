---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-server": minor
"sparkforensics-web": minor
---

A run's remediations now export as one config patch. Reports from the CLI and the MCP `diagnose_run` tool carry `configPatch`. `--config-patch <platform>` (MCP: `configPatchPlatform`) adds paste-ready text for `spark-submit`, AWS Glue job arguments or EMR Serverless `sparkSubmitParameters` and `applicationConfiguration`. On the Findings tab, a closed Config patch row after Clean checks has a platform switch and a copy button. A finding whose recommendation offers alternatives ("either ... or") marks each remediation entry with a 1-based `alternative` option number; `spill`, `autoscalingChurn`, the idle-capacity findings with dynamic allocation off and the AQE skew cases that offer `spark.sql.adaptive.forceOptimizeSkewedJoin` next to a join-key change do this. Those options are listed in `configPatch.alternatives` with the finding type and its stage (`stageId`, null for a run-wide finding) to choose one from, on every surface, and never merged into the patch. On AWS Glue, a worker-sized property is listed in `rendered.skipped` with its reason even without a computed value, and one inside an option is listed in `rendered.skippedInAlternatives` with the same reason. A property without a computed value keeps its direction: `withoutValue` holds `{ key, direction }` entries, option properties carry `direction`, and the Markdown and the dashboard read "raise", "lower" or "set" before its name.
