---
'sparkforensics-cli': minor
'sparkforensics-mcp': minor
'sparkforensics-server': patch
'sparkforensics-web': minor
---

A `partitionSizing` skew finding carries `evidence.medianBytes` and `evidence.skewRatio`, and its evidence panel shows the largest partition, the median and the ratio. **Try a sample run** loads a 5-executor, 23-minute run that scores 1.3 core-h of idle capacity (70% of the run), with spill, shuffle, partition and straggler findings.
