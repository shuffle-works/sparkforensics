---
'sparkforensics-cli': patch
'sparkforensics-mcp': patch
'sparkforensics-server': patch
'sparkforensics-web': patch
---

Slow-stage and shuffle findings on an AQE-coalesced shuffle smaller than one advisory partition no longer call it a partition-count problem. They say AQE merged the small shuffle into few tasks, so the time goes to per-row compute, and offer a repartition or a lower advisory size.
