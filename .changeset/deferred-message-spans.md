---
"mcp-handler": minor
---

Add `telemetry.spanStart: "request"` for tracers that need a child span to start before a streaming route returns. The default still creates the span on reply for compatibility with `@vercel/otel`.
