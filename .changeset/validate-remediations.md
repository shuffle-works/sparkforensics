---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-server": minor
"sparkforensics-web": minor
---

Remediations are validated before they are emitted. A property the run's Spark version does not have, or that a local-mode run ignores, is left out of the remediation list. On a local run, executor memory advice moves to spark.driver.memory, since tasks run in the driver JVM. Where one finding lowers executor memory and another raises it, the raise stays. Where an idle-capacity finding lowers spark.dynamicAllocation.maxExecutors and the autoscaling churn finding raises it, the measured lowering stays. The recommendation names each property left out and why, or says no config change applies when none is left.
