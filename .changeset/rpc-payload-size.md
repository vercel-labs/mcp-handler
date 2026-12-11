---
"mcp-handler": minor
---

Record how large each MCP message is. Message spans now carry `vercel.rpc.request.size` and `vercel.rpc.response.size`, the bytes of the request and of the response as UTF-8 JSON, so Vercel can show the size per tool. Arguments and results are still never recorded.
