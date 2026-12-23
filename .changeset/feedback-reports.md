---
"mcp-handler": minor
---

Feedback reports now carry their text on the span (`vercel.mcp.feedback.task`, `.expected`, `.actual`), with emails and common credentials removed. A report's `tool` is recognized behind a client prefix such as `mcp__server__tool` or in a list of tools. With `experimental_feedback` on, one sentence about the tool is added to the server's `instructions`.
