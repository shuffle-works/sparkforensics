---
'sparkforensics-cli': patch
'sparkforensics-mcp': patch
'sparkforensics-server': patch
'sparkforensics-web': patch
---

Slow-stage and shuffle findings no longer suggest lowering the advisory partition size when AQE coalesced a shuffle that fits in one advisory partition. The slow-stage finding says so, claims no saving from more partitions, and notes when parallelismFirst sizes the merged tasks.
