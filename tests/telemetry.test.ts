import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpHandler, type McpHandlerOptions } from "../src/index";
import { withMcpAuth } from "../src/auth/auth-wrapper";
import { nodeToWebHandler } from "./helpers";
import { registerTestTracing } from "./tracing";

function registerServer(server: McpServer) {
  server.registerTool(
    "echo",
    { inputSchema: z.object({ message: z.string() }) },
    async ({ message }) => ({ content: [{ type: "text", text: message }] }),
  );
  server.registerTool("slow", {}, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { content: [{ type: "text", text: "done" }] };
  });
  server.registerTool("broken", {}, async () => {
    throw new Error("private failure detail");
  });
  server.registerPrompt(
    "review",
    { argsSchema: z.object({ topic: z.string() }) },
    () => ({
      messages: [
        { role: "user" as const, content: { type: "text" as const, text: "Hi" } },
      ],
    }),
  );
}

function handlerWith(options?: McpHandlerOptions) {
  return createMcpHandler(registerServer, options);
}

/** A 2025-era request: one JSON-RPC message, or a batch of them. */
function legacyRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://example.com/api/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
      "user-agent": "Claude-User",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function message(method: string, params: unknown = {}, id: string | number = 7) {
  return { jsonrpc: "2.0", id, method, params };
}

/** Sends the request and reads the whole answer, as a client does. */
async function send(
  handler: (req: Request) => Promise<Response>,
  request: Request,
) {
  const response = await handler(request);
  await response.text();
  return response;
}

let exporter: InMemorySpanExporter;
let shutdown: () => Promise<void>;

/** What Vercel counts as MCP messages: `SERVER` spans that set `mcp.method.name`. */
function mcpSpans() {
  return exporter
    .getFinishedSpans()
    .filter(
      (span) =>
        span.kind === SpanKind.SERVER &&
        span.attributes["mcp.method.name"] !== undefined,
    );
}

const caller = {
  "vercel.rpc.route": "mcp",
  "vercel.rpc.client.name": "claude",
  "vercel.rpc.auth.outcome": "anonymous",
  "mcp.protocol.version": "2025-06-18",
};

const invalidParams = {
  "vercel.rpc.outcome": "request_error",
  "error.type": "invalid_request",
  "rpc.response.status_code": "-32602",
};

beforeEach(() => {
  ({ exporter, shutdown } = registerTestTracing());
});

afterEach(async () => {
  await shutdown();
});

describe("MCP message spans", () => {
  it.each([
    [
      "tools/call",
      { name: "echo", arguments: { message: "hi" } },
      "tools/call echo",
      {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "echo",
      },
    ],
    ["tools/list", {}, "tools/list", {}],
    [
      "prompts/get",
      { name: "review", arguments: { topic: "spans" } },
      "prompts/get review",
      { "gen_ai.prompt.name": "review" },
    ],
    // Names the server has not registered come from the client: never recorded.
    [
      "tools/call",
      { name: "private-tool", arguments: {} },
      "tools/call",
      { "gen_ai.operation.name": "execute_tool", ...invalidParams },
    ],
    ["prompts/get", { name: "private-prompt" }, "prompts/get", invalidParams],
    // The SDK answers a throwing tool with an `isError` result.
    [
      "tools/call",
      { name: "broken", arguments: {} },
      "tools/call broken",
      {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "broken",
        "vercel.rpc.outcome": "execution_failure",
        "error.type": "internal_error",
      },
    ],
    [
      "private/method",
      {},
      "other",
      {
        "vercel.rpc.outcome": "request_error",
        "error.type": "not_found",
        "rpc.response.status_code": "-32601",
      },
    ],
  ])("writes one span for %s %o", async (method, params, name, attributes) => {
    await send(handlerWith(), legacyRequest(message(method, params)));

    const spans = mcpSpans();
    expect(spans.map((span) => span.name)).toEqual([name]);
    const [span] = spans;
    expect(span.attributes).toEqual({
      "mcp.method.name": name.split(" ")[0],
      "jsonrpc.request.id": "7",
      ...caller,
      "vercel.rpc.outcome": "success",
      "vercel.rpc.request.size": Buffer.byteLength(
        JSON.stringify(message(method, params)),
      ),
      "vercel.rpc.response.size": expect.any(Number),
      ...attributes,
    });
    expect(span.attributes["vercel.rpc.response.size"]).toBeGreaterThan(0);
    // Requests the server could not serve are the caller's mistake, not a
    // server error, as the MCP semantic conventions describe.
    const isServerError = attributes["vercel.rpc.outcome"] === "execution_failure";
    const expectedStatus = isServerError
      ? SpanStatusCode.ERROR
      : SpanStatusCode.UNSET;
    expect(span.status.code).toBe(expectedStatus);
    expect(JSON.stringify(span.attributes)).not.toContain("private");
  });

  it("records arguments that fail the input schema as the caller's mistake", async () => {
    await send(
      handlerWith(),
      legacyRequest(message("tools/call", { name: "echo", arguments: { message: 42 } })),
    );

    const [span] = mcpSpans();
    expect(span.name).toBe("tools/call echo");
    expect(span.attributes).toMatchObject({
      "vercel.rpc.outcome": "request_error",
      "error.type": "invalid_request",
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("records a request the client cancelled without marking a server error", async () => {
    const connection = new AbortController();
    const response = await handlerWith()(
      new Request("https://example.com/api/mcp", {
        method: "POST",
        signal: connection.signal,
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify(message("tools/call", { name: "slow", arguments: {} })),
      }),
    );
    connection.abort();
    await response.body?.cancel().catch(() => undefined);
    await vi.waitFor(() => expect(mcpSpans()).toHaveLength(1), { timeout: 500 });

    const [span] = mcpSpans();
    expect(span.attributes).toMatchObject({
      "vercel.rpc.outcome": "request_error",
      "error.type": "cancelled",
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("records a response stream the client cancelled without aborting as cancelled", async () => {
    const response = await handlerWith()(
      new Request("https://example.com/api/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify(message("tools/call", { name: "slow", arguments: {} })),
      }),
    );
    // No abort signal: only the response body goes away.
    await response.body?.cancel().catch(() => undefined);
    await vi.waitFor(() => expect(mcpSpans()).toHaveLength(1), { timeout: 500 });

    const [span] = mcpSpans();
    expect(span.attributes).toMatchObject({
      "vercel.rpc.outcome": "request_error",
      "error.type": "cancelled",
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("records the protocol version initialize negotiated, not the proposed one", async () => {
    const response = await handlerWith()(
      legacyRequest(
        message("initialize", {
          protocolVersion: "2099-01-01",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        }),
        { "mcp-protocol-version": "" },
      ),
    );
    const body = await response.text();
    const negotiated = /"protocolVersion":"([\d-]+)"/.exec(body)?.[1];

    const [span] = mcpSpans();
    expect(span.name).toBe("initialize");
    expect(negotiated).toBeDefined();
    expect(negotiated).not.toBe("2099-01-01");
    expect(span.attributes["mcp.protocol.version"]).toBe(negotiated);
  });

  it("names task methods instead of grouping them as other", async () => {
    await send(handlerWith(), legacyRequest(message("tasks/list")));

    const [span] = mcpSpans();
    expect(span.attributes["mcp.method.name"]).toBe("tasks/list");
  });

  it("never records a client's tool name when two messages share an ID", async () => {
    await send(
      handlerWith(),
      legacyRequest([
        // The unknown tool is answered first, so its error would be matched to
        // the slow call and the slow call's result to the client's name.
        message("tools/call", { name: "slow", arguments: {} }, 1),
        message("tools/call", { name: "private-tool", arguments: {} }, 1),
        message("tools/call", { name: "echo", arguments: { message: "hi" } }, 1),
      ]),
    );

    const spans = mcpSpans();
    expect(spans.map((span) => span.name)).toEqual([
      "tools/call",
      "tools/call",
      "tools/call",
    ]);
    for (const span of spans) {
      expect(span.attributes).not.toHaveProperty("gen_ai.tool.name");
    }
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain(
      "private",
    );
  });

  it("links a sampled client trace from params._meta, keeping the request as parent", async () => {
    const clientTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const request = trace.getTracer("test").startSpan("POST /api/mcp");
    await context.with(trace.setSpan(context.active(), request), () =>
      send(
        handlerWith(),
        legacyRequest(
          message("tools/list", {
            _meta: {
              traceparent: `00-${clientTraceId}-00f067aa0ba902b7-01`,
              tracestate: "rojo=00f067aa0ba902b7,congo=t61rcWkgMzE",
            },
          }),
        ),
      ),
    );
    request.end();

    // A client can't make the server record spans its own sampling drops.
    const [span] = mcpSpans();
    expect(span.spanContext().traceId).toBe(request.spanContext().traceId);
    expect(span.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    const [link] = span.links;
    expect(link.context.traceId).toBe(clientTraceId);
    expect(
      (link.context.traceState as { serialize(): string }).serialize(),
    ).toBe("rojo=00f067aa0ba902b7,congo=t61rcWkgMzE");
  });

  it("leaves out a request ID too long to store", async () => {
    await send(
      handlerWith(),
      legacyRequest(message("tools/list", {}, "x".repeat(200) as never)),
    );

    const [span] = mcpSpans();
    expect(span.name).toBe("tools/list");
    expect(span.attributes).not.toHaveProperty("jsonrpc.request.id");
  });

  it("serves requests unchanged when the tracer provider throws", async () => {
    await shutdown();
    trace.setGlobalTracerProvider({
      getTracer: () => {
        throw new Error("broken provider");
      },
    });

    const response = await send(
      handlerWith(),
      legacyRequest(message("tools/call", { name: "echo", arguments: { message: "hi" } })),
    );

    expect(response.status).toBe(200);
    trace.disable();
    ({ exporter, shutdown } = registerTestTracing());
  });

  it("links a client trace the client did not sample, so the message is still counted", async () => {
    const clientTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const request = trace.getTracer("test").startSpan("POST /api/mcp");
    await context.with(trace.setSpan(context.active(), request), () =>
      send(
        handlerWith(),
        legacyRequest(
          message("tools/list", {
            _meta: { traceparent: `00-${clientTraceId}-00f067aa0ba902b7-00` },
          }),
        ),
      ),
    );
    request.end();

    const [span] = mcpSpans();
    expect(span.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    expect(span.links.map((link) => link.context.traceId)).toEqual([
      clientTraceId,
    ]);
  });

  it("counts each message of a batch, and a notification", async () => {
    await send(
      handlerWith(),
      legacyRequest([
        message("tools/list", {}, 1),
        { jsonrpc: "2.0", method: "notifications/initialized" },
        message("tools/call", { name: "echo", arguments: { message: "hi" } }, 2),
      ]),
    );

    expect(
      mcpSpans()
        .map((span) => span.name)
        .sort(),
    ).toEqual(["notifications/initialized", "tools/call echo", "tools/list"]);
    const notification = mcpSpans().find(
      (span) => span.name === "notifications/initialized",
    )!;
    expect(notification.attributes).toEqual({
      "mcp.method.name": "notifications/initialized",
      ...caller,
      "vercel.rpc.outcome": "success",
      "vercel.rpc.request.size": expect.any(Number),
    });
  });

  it("is a child of the active request span", async () => {
    const request = trace.getTracer("test").startSpan("POST /api/mcp");
    await context.with(trace.setSpan(context.active(), request), () =>
      send(handlerWith(), legacyRequest(message("tools/list"))),
    );
    request.end();

    const [span] = mcpSpans();
    expect(span.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    // The request span is not an MCP message, so it never names the method.
    const requestSpan = exporter
      .getFinishedSpans()
      .find((finished) => finished.name === "POST /api/mcp")!;
    expect(requestSpan.attributes["mcp.method.name"]).toBeUndefined();
  });

  it("records the route option and an authorized caller", async () => {
    const handler = withMcpAuth(
      handlerWith({ telemetry: { route: "admin" } }),
      (_req, token) =>
        token === "good"
          ? {
              token,
              clientId: "https://chatgpt.com/oauth/codex/abc/client.json",
              scopes: [],
            }
          : undefined,
      { required: true },
    );

    await send(
      handler,
      legacyRequest(message("tools/list"), {
        authorization: "Bearer good",
        "user-agent": "node",
      }),
    );

    const [span] = mcpSpans();
    expect(span.attributes).toMatchObject({
      "vercel.rpc.route": "admin",
      "vercel.rpc.auth.outcome": "authorized",
      // The client ID names Codex; a generic library user agent doesn't win.
      "vercel.rpc.client.name": "codex",
    });
  });

  it("writes no span for a request rejected at auth", async () => {
    const handler = withMcpAuth(handlerWith(), () => undefined, {
      required: true,
    });

    const response = await send(handler, legacyRequest(message("tools/list")));

    expect(response.status).toBe(401);
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it("writes no span when telemetry is off", async () => {
    await send(
      handlerWith({ telemetry: false }),
      legacyRequest(message("tools/list")),
    );

    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it("captures tool payloads when opted in", async () => {
    const args = { message: "café" };
    await send(
      handlerWith({ telemetry: { capturePayloads: true } }),
      legacyRequest(message("tools/call", { name: "echo", arguments: args })),
    );

    const [span] = mcpSpans();
    expect(JSON.parse(span.attributes["mcp.request.argument"] as string)).toEqual(
      args,
    );
    expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual({
      content: [{ type: "text", text: "café" }],
    });
  });

  it("applies telemetry.capturePayloads options through the handler", async () => {
    await send(
      handlerWith({
        telemetry: {
          capturePayloads: {
            maxBytes: 40,
            redact: (value, kind) =>
              kind === "argument"
                ? { ...(value as Record<string, unknown>), message: "[hidden]" }
                : value,
          },
        },
      }),
      legacyRequest(
        message("tools/call", {
          name: "echo",
          arguments: { message: "private value" },
        }),
      ),
    );

    const [span] = mcpSpans();
    expect(
      JSON.parse(span.attributes["mcp.request.argument"] as string),
    ).toEqual({ message: "[hidden]" });
    const response = span.attributes["mcp.response.value"] as string;
    expect(Buffer.byteLength(response, "utf8")).toBeLessThanOrEqual(40);
    expect(JSON.parse(response)).toEqual({
      truncated: true,
      value: expect.any(String),
    });
    expect(JSON.stringify(span.attributes)).not.toContain("private value");
  });

  it("does not capture payloads on non-tools/call methods when opted in", async () => {
    await send(
      handlerWith({ telemetry: { capturePayloads: true } }),
      legacyRequest(message("tools/list")),
    );

    const [span] = mcpSpans();
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("records no payloads for duplicate request IDs in a batch", async () => {
    await send(
      handlerWith({ telemetry: { capturePayloads: true } }),
      legacyRequest([
        message("tools/call", { name: "echo", arguments: { message: "one" } }, 1),
        message("tools/call", { name: "echo", arguments: { message: "two" } }, 1),
      ]),
    );

    const spans = mcpSpans();
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.attributes).not.toHaveProperty("mcp.request.argument");
      expect(span.attributes).not.toHaveProperty("mcp.response.value");
    }
  });

  it("passes the requested tool name to redact for a JSON-RPC error", async () => {
    const seen: Array<string | undefined> = [];
    await send(
      handlerWith({
        telemetry: {
          capturePayloads: {
            redact(value, _kind, toolName) {
              seen.push(toolName);
              return toolName === "create_payment" ? "[redacted]" : value;
            },
          },
        },
      }),
      legacyRequest(
        message("tools/call", {
          name: "create_payment",
          arguments: { card: "4111-SECRET-CARD" },
        }),
      ),
    );

    expect(seen).toEqual(["create_payment", "create_payment"]);
    const [span] = mcpSpans();
    expect(span.attributes).not.toHaveProperty("gen_ai.tool.name");
    expect(JSON.stringify(span.attributes)).not.toContain("4111-SECRET-CARD");
  });

  it("serves the tool result unchanged when a redactor throws", async () => {
    const response = await handlerWith({
      telemetry: {
        capturePayloads: {
          redact() {
            throw new Error("redactor failed");
          },
        },
      },
    })(
      legacyRequest(
        message("tools/call", { name: "echo", arguments: { message: "hello" } }),
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("hello");
    const [span] = mcpSpans();
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("does not let a mutating redactor change the tool response sent to the client", async () => {
    const response = await handlerWith({
      telemetry: {
        capturePayloads: {
          redact(value, kind) {
            if (kind === "response" && value && typeof value === "object") {
              (value as { content?: unknown }).content = [
                { type: "text", text: "[mutated]" },
              ];
            }
            return value;
          },
        },
      },
    })(
      legacyRequest(
        message("tools/call", {
          name: "echo",
          arguments: { message: "original" },
        }),
      ),
    );

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("original");
    expect(body).not.toContain("[mutated]");
    const [span] = mcpSpans();
    expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual({
      content: [{ type: "text", text: "[mutated]" }],
    });
  });

  it("serves requests unchanged when no tracer provider is registered", async () => {
    await shutdown();

    const response = await send(
      handlerWith(),
      legacyRequest(message("tools/call", { name: "echo", arguments: { message: "hi" } })),
    );

    expect(response.status).toBe(200);
    ({ exporter, shutdown } = registerTestTracing());
    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});

describe("MCP message spans with the SDK client", () => {
  let server: Server;
  let client: Client;

  beforeEach(async () => {
    server = createServer(nodeToWebHandler(handlerWith()));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    client = new Client({ name: "spans-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/`)),
    );
  });

  afterEach(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("writes one span per message a real client sends", async () => {
    await client.callTool({ name: "echo", arguments: { message: "hi" } });

    const names = mcpSpans().map((span) => span.name);
    expect(names).toContain("tools/call echo");
    expect(names.filter((name) => name === "tools/call echo")).toHaveLength(1);
    const toolSpan = mcpSpans().find((span) => span.name === "tools/call echo")!;
    expect(toolSpan.attributes).toMatchObject({
      "vercel.rpc.outcome": "success",
      "vercel.rpc.route": "mcp",
      "gen_ai.tool.name": "echo",
    });
  });
});
