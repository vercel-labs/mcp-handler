---
"mcp-handler": patch
---

Return `401 invalid_token` when `withMcpAuth` is optional and the request presents a Bearer token that `verifyToken` rejects, instead of continuing as an anonymous request.
