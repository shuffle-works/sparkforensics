---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-server": minor
"sparkforensics-web": minor
---

A run's remediations now export as one config patch. Reports from the CLI and the MCP `diagnose_run` tool carry `configPatch`. `--config-patch <platform>` (MCP: `configPatchPlatform`) adds paste-ready text for `spark-submit`, AWS Glue job arguments or EMR Serverless `sparkSubmitParameters` and `applicationConfiguration`. On the Findings tab, a closed Config patch row after Clean checks has a platform switch and a copy button.
