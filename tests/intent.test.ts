import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { fromJsonSchema, type McpServer } from "@modelcontextprotocol/server";
import type { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpHandler, type McpHandlerOptions } from "../src/index";
import { nodeToWebHandler } from "./helpers";
import { registerTestTracing } from "./tracing";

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

const INTENT = "vercel.mcp.intent";

describe("experimental_intent", () => {
  let exporter: InMemorySpanExporter;
  let shutdown: () => Promise<void>;

  beforeEach(() => {
    ({ exporter, shutdown } = registerTestTracing());
  });

  afterEach(async () => {
    await shutdown();
  });

  /** The intent on the span of the one call made. */
  const recordedIntent = () => {
    const [span] = exporter.getFinishedSpans();
    return span?.attributes[INTENT];
  };

  it("records the intent on the span of the call", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    await call(handler, "get_order", {
      id: "42",
      intent: "Check where the order is",
    });

    const [span] = exporter.getFinishedSpans();
    expect(span.attributes["gen_ai.tool.name"]).toBe("get_order");
    expect(span.attributes[INTENT]).toBe("Check where the order is");
  });

  it("records the intent of a call to a tool without arguments", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    await call(handler, "list_orders", { intent: "See what the user ordered" });

    expect(recordedIntent()).toBe("See what the user ordered");
  });

  it("removes emails and credentials from the intent", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    await call(handler, "get_order", {
      id: "42",
      intent: "Find the order of ana@example.com",
    });

    expect(recordedIntent()).toBe("Find the order of [redacted]");
  });

  it("cuts a long intent", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    await call(handler, "get_order", {
      id: "42",
      intent: "word ".repeat(1000),
    });

    expect(String(recordedIntent()).length).toBeLessThanOrEqual(512);
  });

  it.each([
    ["is left out", {}],
    ["is not text", { intent: { goal: "orders" } }],
    ["is blank", { intent: "  " }],
  ])("records nothing when the intent %s", async (_case, args) => {
    const { handler } = storeServer({ experimental_intent: true });

    const result = await call(handler, "get_order", { id: "42", ...args });

    expect(result.isError).toBeUndefined();
    expect(recordedIntent()).toBeUndefined();
  });

  it("records nothing for a tool's own intent argument", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    await call(handler, "classify", { intent: 3 });

    expect(recordedIntent()).toBeUndefined();
  });

  it("records nothing when the tool's own schema rejects the call", async () => {
    const { handler } = storeServer({ experimental_intent: true });

    await call(handler, "get_order", { id: 42, intent: "Check the order" });

    expect(recordedIntent()).toBeUndefined();
  });

  it("adds no argument when spans are turned off", async () => {
    const { handler } = storeServer({
      experimental_intent: true,
      telemetry: false,
    });

    const schemas = await listedSchemas(handler);

    expect(schemas.get_order?.properties).not.toHaveProperty("intent");
  });

  it("adds no argument when the app registered no tracer", async () => {
    await shutdown();
    const { handler } = storeServer({ experimental_intent: true });

    const schemas = await listedSchemas(handler);

    expect(schemas.get_order?.properties).not.toHaveProperty("intent");
  });

  it("adds no argument to the feedback tool", async () => {
    const { handler } = storeServer({
      experimental_intent: true,
      experimental_feedback: true,
    });

    const schemas = await listedSchemas(handler);

    expect(schemas.get_order?.properties).toHaveProperty("intent");
    expect(schemas.send_feedback?.properties).not.toHaveProperty("intent");
  });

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
    [
      "takes keys of any name",
      z.record(z.string(), z.string()),
      { intent: "buy", other: "x" },
    ],
    [
      "takes only some key names",
      z.record(z.enum(["a", "b"]), z.number()),
      { a: 1, b: 2 },
    ],
    [
      "requires an intent of its own",
      fromJsonSchema({
        type: "object",
        required: ["intent"],
        additionalProperties: { type: "string" },
      }),
      { intent: "buy" },
    ],
  ])("leaves a tool that %s as it is", async (_case, inputSchema, args) => {
    let received: unknown;
    const handler = createMcpHandler(
      (server: McpServer) => {
        server.registerTool("open", { inputSchema }, async (input) => {
          received = input;
          return text("done");
        });
      },
      { experimental_intent: true },
    );

    const schemas = await listedSchemas(handler);
    const result = await call(handler, "open", args);

    expect(schemas.open?.properties ?? {}).not.toHaveProperty("intent");
    expect(result.isError).toBeUndefined();
    expect(received).toEqual(args);
  });

  it("passes on what the tool's own schema turns the arguments into", async () => {
    let received: unknown;
    const handler = createMcpHandler(
      (server: McpServer) => {
        server.registerTool(
          "find",
          {
            inputSchema: z.object({
              id: z.string().transform((id) => Number(id)),
              limit: z.number().default(10),
            }),
          },
          async (input) => {
            received = input;
            return text("done");
          },
        );
      },
      { experimental_intent: true },
    );

    await call(handler, "find", { id: "42", intent: "Find the order" });

    expect(received).toEqual({ id: 42, limit: 10 });
  });

  it("keeps the argument when the app replaces a tool's callback or schema", async () => {
    const received: Record<string, unknown> = {};
    const handler = createMcpHandler(
      (server: McpServer) => {
        server
          .registerTool("plain", {}, async () => text("old"))
          .update({
            callback: async (ctx) => {
              received.plain = typeof ctx?.mcpReq;
              return text("new");
            },
          });
        server
          .registerTool(
            "typed",
            { inputSchema: { id: z.string() } },
            async () => text("old"),
          )
          .update({
            paramsSchema: z.object({ id: z.string(), n: z.number() }),
            callback: async (input) => {
              received.typed = input;
              return text("new");
            },
          });
      },
      { experimental_intent: true },
    );

    const schemas = await listedSchemas(handler);
    await call(handler, "plain", { intent: "Try the tool" });
    await call(handler, "typed", { id: "1", n: 2, intent: "Try the tool" });

    expect(schemas.plain?.required).toEqual(["intent"]);
    expect(schemas.typed?.required).toEqual(["id", "n", "intent"]);
    expect(received).toEqual({ plain: "object", typed: { id: "1", n: 2 } });
    expect(
      exporter.getFinishedSpans().map((span) => span.attributes[INTENT]),
    ).toEqual([undefined, "Try the tool", "Try the tool"]);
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
