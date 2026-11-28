---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-server": minor
"sparkforensics-analyze": minor
"sparkforensics": minor
---

Add two platform findings that fire only when the log identifies Amazon EMR (the `EMR_RELEASE_LABEL` system property) or Databricks on AWS (`spark.databricks.clusterUsageTags.*`). Logs that identify no platform stay silent.

- `gravitonCandidate` (tag `ARCH`): the driver ran on x86_64 on a release that supports Arm instances. It is informational and low confidence, and GPU runs and releases without Arm support stay silent. The architecture comes from the `os.arch` system property, and on Databricks from the runtime string only when `os.arch` is missing.
- `unsupportedRuntime` (tag `EOS`): the run started on or after the date its release left vendor support. The dates are a table copied from the EMR support lifecycle page and the Databricks Runtime end-of-support pages, with no network call. Databricks Runtime 10.4 LTS and earlier, which the eos page lists with no date, use 2026-11-28, the day the page confirmed end of life. Other releases the table does not list stay silent.

There is no table-format finding for Iceberg or Delta: the vendor guidance for them concerns table properties and catalog state, which the event log does not record. The parser reads the platform from the environment update's system properties and keeps only the platform, its release and the architecture.
