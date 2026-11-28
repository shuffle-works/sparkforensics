---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-analyze": minor
"sparkforensics": minor
---

`--auto-baseline` (CLI) and `autoBaseline` (MCP `compare_runs`) find the regression baseline on a Spark History Server: the most recent completed application with the same application name that started before the run. The result names the baseline and the reason in `baselineSelection`. With no match both analyze the run alone: `compare_runs` returns it as `run`, next to `baselineSelection`, and the CLI still exits 5 when a flag needs a baseline. With `format: "md"` the MCP Markdown starts with the reason. `--redact` and `redact` pseudonymize `baselineSelection`.
