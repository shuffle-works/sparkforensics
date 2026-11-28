---
"sparkforensics-analyze": patch
"sparkforensics-cli": patch
"sparkforensics-mcp": patch
"sparkforensics-server": patch
"sparkforensics": patch
"sparkforensics-web": patch
---

Every `remediation` entry on a finding row gains a `surface` field that says where the fix is applied: `config` for a job-level Spark property, `infra` for a property that sizes or counts executors or the driver, `data` for table layout or statistics, and `code` for the job's own code. This covers the CLI JSON report, the full `diagnose_run` view and `get_finding_evidence` in MCP. The Markdown report adds a `fix applies to` line to each finding with a fix, and the Advanced view of the dashboard shows an `Applies to` line.
