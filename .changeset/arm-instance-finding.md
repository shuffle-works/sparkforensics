---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-server": minor
"sparkforensics-analyze": minor
"sparkforensics": minor
---

Add the `gravitonCandidate` finding (tag `ARCH`). When the log identifies Amazon EMR (the `EMR_RELEASE_LABEL` system property) or Databricks on AWS (`spark.databricks.clusterUsageTags.*`) and the driver ran on x86_64 on a release that supports Arm instances, the run reports an informational, low-confidence finding that names the platform release and suggests trying Arm instances. GPU runs and releases without Arm support stay silent, and so do logs that identify no platform. The parser reads the platform from the environment update's system properties and keeps only the platform, its release and the architecture.
