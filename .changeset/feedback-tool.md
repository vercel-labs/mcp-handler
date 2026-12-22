---
"mcp-handler": minor
---

Add `experimental_feedback`. When it is on, the server gets a `send_feedback` tool that agents call to report a tool that failed, was confusing, or is missing. Each report is recorded on its MCP span as `vercel.mcp.feedback.type`, `.impact`, `.tool` and `.model`, all bounded values. Off by default, and no other tool changes.
