---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-analyze": minor
"sparkforensics": minor
---

`--auto-baseline` (CLI) and `autoBaseline` (MCP `compare_runs`) find the regression baseline on a Spark History Server: the most recent completed application with the same application name that started before the run. The result names the baseline and the reason in `baselineSelection`. With no match the CLI analyzes the run alone, and `compare_runs` fails with the new `no-baseline-found` code.
