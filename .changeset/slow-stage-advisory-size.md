---
'sparkforensics-cli': patch
'sparkforensics-mcp': patch
'sparkforensics-server': patch
'sparkforensics-web': patch
---

Slow-stage findings no longer suggest lowering the advisory partition size when each task already reads less than it. The finding says so, and notes when parallelismFirst sizes the merged tasks.
