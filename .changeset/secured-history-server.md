---
'sparkforensics-cli': minor
'sparkforensics-mcp': minor
---

The CLI reads a secured Spark History Server with `--shs-header`, `--shs-header-env`, `--shs-bearer-env`, `--shs-basic-env` and `--shs-ca-file` (and `--baseline-shs-*` twins), so no secret has to be on the command line. The MCP server reads `SPARKFORENSICS_SHS_BEARER_TOKEN`, `SPARKFORENSICS_SHS_BASIC_AUTH`, `SPARKFORENSICS_SHS_HEADERS` and `SPARKFORENSICS_SHS_CA_FILE`.
