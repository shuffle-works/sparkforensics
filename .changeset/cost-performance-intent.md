---
'sparkforensics-cli': minor
'sparkforensics-mcp': minor
'sparkforensics-server': minor
'sparkforensics-web': minor
---

Add a cost or performance intent. `--intent cost|performance` on the CLI, `intent` on `diagnose_run` and a Run time and Core time toggle at Advanced on the dashboard order findings and fix groups by the core time or the run time their fixes recover. A fix that raises capacity under cost, or lowers it under performance, is marked with the reason, and its size is not estimated. For `rightSizing`, `intentNote.timeCostMs` gives the modeled time cost under either intent, and its guard states that cost, or is dropped when the cost is zero. Without an intent, reports are unchanged.

The export data format is now version 5: the interpretation carries the intent ranking and guards. The exported dashboard refuses a file written as version 4, so re-export it with the current CLI or dashboard.
