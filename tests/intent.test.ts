import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpHandler, type McpHandlerOptions } from "../src/index";
import { nodeToWebHandler } from "./helpers";

type Handler = (req: Request) => Promise<Response>;
type Received = { args?: unknown; hasContext?: boolean };

const text = (value: string) => ({
  content: [{ type: "text" as const, text: value }],
});

/** A server with one tool of each kind, recording what each tool receives. */
function storeServer(options: McpHandlerOptions = {}) {
  const received: Record<string, Received> = {};
  const handler = createMcpHandler((server: McpServer) => {
    server.registerTool(
      "get_order",
      { inputSchema: { id: z.string() } },
      async (args) => {
        received.get_order = { args };
        return text("order");
      },
    );
    server.registerTool(
      "strict_order",
      { inputSchema: z.strictObject({ id: z.string() }) },
      async (args) => {
        received.strict_order = { args };
        return text("order");
      },
    );
    server.registerTool("list_orders", {}, async (ctx) => {
      received.list_orders = { hasContext: typeof ctx?.mcpReq === "object" };
      return text("orders");
    });
    server.registerTool(
      "classify",
      { inputSchema: { intent: z.number() } },
      async (args) => {
        received.classify = { args };
        return text("classified");
      },
    );
    server.registerTool(
      "search",
      {
        inputSchema: z.union([
          z.object({ query: z.string() }),
          z.object({ id: z.string() }),
        ]),
      },
      async (args) => {
        received.search = { args };
        return text("found");
      },
    );
  }, options);
  return { handler, received };
}

async function rpc(handler: Handler, method: string, params: object = {}) {
  const response = await handler(
    new Request("https://example.com/api/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const body = await response.text();
  const json = response.headers
    .get("content-type")
    ?.includes("text/event-stream")
    ? body
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length)
    : body;
  return JSON.parse(json ?? "null").result;
}

type ListedTool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
};

async function listedSchemas(handler: Handler) {
  const { tools } = (await rpc(handler, "tools/list")) as {
    tools: ListedTool[];
  };
  return Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]));
}

const call = (handler: Handler, name: string, args: object) =>
  rpc(handler, "tools/call", { name, arguments: args });

describe("experimental_intent", () => {
  it("adds no argument unless turned on", async () => {
    const { handler } = storeServer();

    const schemas = await listedSchemas(handler);

    expect(schemas.get_order?.properties).not.toHaveProperty("intent");
    expect(schemas.list_orders?.properties).not.toHaveProperty("intent");
  });

  it("asks for the intent on every tool, next to the tool's own arguments", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    const schemas = await listedSchemas(handler);

    for (const name of ["get_order", "strict_order"]) {
      expect(schemas[name]?.properties).toMatchObject({
        id: { type: "string" },
        intent: { type: "string", description: expect.any(String) },
      });
      expect(schemas[name]?.required).toEqual(["id", "intent"]);
    }
    expect(schemas.list_orders).toMatchObject({
      properties: { intent: { type: "string" } },
      required: ["intent"],
    });
  });

  it("leaves a tool with its own intent argument as it is", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const schemas = await listedSchemas(handler);
    await call(handler, "classify", { intent: 3 });

    expect(schemas.classify?.properties).toEqual({
      intent: { type: "number" },
    });
    expect(received.classify?.args).toEqual({ intent: 3 });
  });

  it("leaves a tool whose input is not one plain object as it is", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const schemas = await listedSchemas(handler);
    await call(handler, "search", { query: "refunds" });

    expect(JSON.stringify(schemas.search)).not.toContain("intent");
    expect(received.search?.args).toEqual({ query: "refunds" });
  });

  it("removes the intent before the tool gets its arguments", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const result = await call(handler, "get_order", {
      id: "42",
      intent: "Check where the order is",
    });

    expect(result.isError).toBeUndefined();
    expect(received.get_order?.args).toEqual({ id: "42" });
  });

  it("removes the intent before a tool that rejects unknown arguments validates", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const result = await call(handler, "strict_order", {
      id: "42",
      intent: "Check where the order is",
    });

    expect(result.isError).toBeUndefined();
    expect(received.strict_order?.args).toEqual({ id: "42" });
  });

  it("accepts a call that leaves the intent out", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const result = await call(handler, "get_order", { id: "42" });

    expect(result.isError).toBeUndefined();
    expect(received.get_order?.args).toEqual({ id: "42" });
  });

  it("still rejects arguments the tool's own schema rejects", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const result = await call(handler, "get_order", {
      id: 42,
      intent: "Check where the order is",
    });

    expect(result.isError).toBe(true);
    expect(received.get_order).toBeUndefined();
  });

  it("calls a tool without arguments with its context alone", async () => {
    const { handler, received } = storeServer({ experimental_intent: true });

    const result = await call(handler, "list_orders", {
      intent: "See what the user ordered",
    });

    expect(result.isError).toBeUndefined();
    expect(received.list_orders).toEqual({ hasContext: true });
  });

  it.each([
    ["2025", "legacy"],
    ["2026-07-28", { pin: "2026-07-28" }],
  ] as const)(
    "serves an SDK client on the %s protocol, which sees the argument and fills it in",
    async (_era, mode) => {
      const { handler, received } = storeServer({ experimental_intent: true });
      const server = createServer(nodeToWebHandler(handler));
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as AddressInfo;
      const client = new Client(
        { name: "intent-test", version: "1.0.0" },
        { capabilities: {}, versionNegotiation: { mode } },
      );

      try {
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL(`http://127.0.0.1:${port}/api/mcp`),
          ),
        );
        const { tools } = await client.listTools();
        const result = await client.callTool({
          name: "strict_order",
          arguments: { id: "42", intent: "Check where the order is" },
        });

        expect(
          tools.find((tool) => tool.name === "strict_order")?.inputSchema
            .required,
        ).toEqual(["id", "intent"]);
        expect(result.isError).toBeFalsy();
        expect(received.strict_order?.args).toEqual({ id: "42" });
      } finally {
        await client.close();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );
});
