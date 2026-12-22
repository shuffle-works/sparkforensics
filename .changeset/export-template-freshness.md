---
"sparkforensics-cli": patch
---

`--export-html` run from a source checkout warns on stderr when the export template is built from older sources, and prefers a current `dist-export/` over a stale `export-template/`.
