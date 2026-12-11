---
'sparkforensics-cli': minor
'sparkforensics-mcp': minor
---

The CLI reads a secured Spark History Server with `--shs-header`, `--shs-bearer-env` and `--shs-ca-file` (and `--baseline-shs-*` twins). The MCP server reads `SPARKFORENSICS_SHS_BEARER_TOKEN`, `SPARKFORENSICS_SHS_HEADERS` and `SPARKFORENSICS_SHS_CA_FILE`.
