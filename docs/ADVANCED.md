# Advanced Usage

## Dynamic Routing

For multi-tenant or dynamic MCP servers:

```typescript
// app/dynamic/[p]/mcp/route.ts
import { createMcpHandler } from "mcp-handler";
import type { NextRequest } from "next/server";
import { z } from "zod";

const handler = async (
  req: NextRequest,
  { params }: { params: Promise<{ p: string }> },
) => {
  const { p } = await params;

  return createMcpHandler((server) => {
    server.registerTool(
      "roll_dice",
      {
        title: "Roll Dice",
        description: `Roll a dice for tenant ${p}.`,
        inputSchema: z.object({ sides: z.number().int().min(2) }),
      },
      async ({ sides }) => {
        const value = 1 + Math.floor(Math.random() * sides);
        return {
          content: [
            { type: "text", text: `🎲 Tenant ${p} rolled a ${value}!` },
          ],
        };
      },
    );
  })(req);
};

export { handler as GET, handler as POST };
```

## Options

`createMcpHandler` takes a single options object: the SDK's `ServerOptions`
(capabilities, instructions, ...) plus handler-level extras.

```typescript
type McpHandlerOptions = ServerOptions & {
  serverInfo?: { name: string; version: string }; // Reported to clients during initialization
  verboseLogs?: boolean; // Enable debug logging
  onEvent?: (event: McpEvent) => void; // Analytics/debugging callback
  maxSubscriptions?: number; // Maximum subscriptions/listen streams; 0 disables them
};
```

## Serverless Timeouts

If your logs show `Task timed out` errors on the MCP route while tool calls
still work, an idle client stream is probably holding the function open.

Clients on the 2026-07-28 protocol can open a `subscriptions/listen` stream to
hear about changes, such as a new tool list. The stream stays open until the
client closes it, so a serverless function keeps running until the platform
stops it. The client can then open another stream.

If your server doesn't send change notifications, turn these streams off:

```typescript
const handler = createMcpHandler(
  (server) => {
    // Register your tools here
  },
  { maxSubscriptions: 0 },
);
```

The handler then answers each `subscriptions/listen` request right away with a
"Subscription limit reached" error. Tool calls work as before.

## Nuxt Usage

```typescript
// server/routes/mcp.ts
import { createMcpHandler } from "mcp-handler";
import { fromWebHandler } from "h3";
import { z } from "zod";

const handler = createMcpHandler((server) => {
  server.registerTool(
    "roll_dice",
    {
      title: "Roll Dice",
      description: "Roll a dice with a specified number of sides.",
      inputSchema: z.object({ sides: z.number().int().min(2) }),
    },
    async ({ sides }) => {
      const value = 1 + Math.floor(Math.random() * sides);
      return {
        content: [{ type: "text", text: `🎲 You rolled a ${value}!` }],
      };
    },
  );
});

export default fromWebHandler(handler);
```
