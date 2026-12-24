---
"mcp-handler": minor
---

With `experimental_intent` on, what agents write as the intent of a tool call is recorded on its span as `vercel.mcp.intent`, cut to 512 characters, with emails and common credentials removed. The argument is only added when spans are written, and never to the feedback tool.
