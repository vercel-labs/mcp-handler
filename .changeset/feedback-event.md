---
"mcp-handler": minor
---

The `send_feedback` tool takes three text fields, `task`, `expected` and `actual`, and each report is handed to `onEvent` as a `FEEDBACK_RECEIVED` event. The text is cut to 2,000 characters and has emails and common credentials removed. The tool is now also added when `onEvent` is set and no spans are written.
