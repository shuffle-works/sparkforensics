---
"sparkforensics-web": patch
---

Fix loading and restoring runs in the dashboard. Restored runs offer no Retry for task data they did not keep. When a History Server download fails or passes 1 GiB, the drop zone says why. Each load starts at zero progress. If a drop on an open dashboard is refused, the run stays open, and a replaced run stays restorable.
