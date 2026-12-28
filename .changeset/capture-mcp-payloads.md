---
"mcp-handler": minor
---

Add opt-in `telemetry.capturePayloads` to record `tools/call` arguments and results on MCP spans as the OpenLLMetry `mcp.request.argument` and `mcp.response.value` JSON strings. Capture is off by default, enforces a 65536-byte UTF-8 cap per payload (`maxBytes`), supports a `redact` hook that can transform or drop payloads, and fails safe on unserializable values and redactor errors.
