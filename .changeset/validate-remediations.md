---
"sparkforensics-cli": minor
"sparkforensics-mcp": minor
"sparkforensics-server": minor
"sparkforensics-web": minor
---

Remediations are validated before they are emitted. A property the run's Spark version does not have, or that a local-mode run ignores, is left out of the remediation list. Where one finding lowers a property that another raises (executor memory, the dynamic allocation executor bounds), the raise stays and the lowering is removed. The recommendation names each property left out and why.
