---
'sparkforensics-cli': patch
'sparkforensics-mcp': patch
'sparkforensics-server': patch
'sparkforensics-web': patch
---

Slow-stage and shuffle findings on an AQE-coalesced shuffle smaller than one advisory partition no longer call it a partition-count problem. They say AQE merged the small shuffle into few tasks, name an advisory partition size that spreads it over more tasks (or a repartition before the expensive step), and note when parallelismFirst caps the merged tasks.
