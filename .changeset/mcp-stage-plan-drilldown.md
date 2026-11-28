---
"sparkforensics-mcp": minor
"sparkforensics-server": minor
---

Add the MCP tools `get_stage`, `get_failed_tasks` and `get_sql_plan`. They return one stage with its task quantiles, the failed tasks of a stage with Spark's reasons, and one SQL plan as a bounded operator list, so an agent can dig into a finding. All three honor `redact`.
