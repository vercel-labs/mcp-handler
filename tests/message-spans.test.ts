import type { McpServer } from "@modelcontextprotocol/server";
import { SpanStatusCode } from "@opentelemetry/api";
import type { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpClientName } from "../src/telemetry/attributes";
import type { McpPayloadCaptureOptions } from "../src/telemetry";
import { traceMcpMessages } from "../src/telemetry/message-spans";
import { getMcpTracing } from "../src/telemetry/otel-api";
import { registerTestTracing } from "./tracing";

let exporter: InMemorySpanExporter;
let shutdown: () => Promise<void>;

beforeEach(() => {
  ({ exporter, shutdown } = registerTestTracing());
});

afterEach(async () => {
  await shutdown();
});

type FakeTransport = {
  onmessage?: (message: unknown) => void;
  onclose?: () => void;
  send: (message: unknown) => Promise<void>;
};

/** A traced server on a fake transport, to answer messages by hand. */
async function tracedTransport(
  options: {
    throwOnMessage?: boolean;
    capturePayloads?: boolean | McpPayloadCaptureOptions;
  } = {},
) {
  const transport: FakeTransport = { send: async () => {} };
  const server = {
    connect: async (connected: FakeTransport) => {
      connected.onmessage = () => {
        if (options.throwOnMessage) throw new Error("handler failed");
      };
      connected.onclose = () => {};
    },
  } as unknown as McpServer;
  traceMcpMessages(server, {
    tracing: getMcpTracing()!,
    callerAttributes: {},
    capturePayloads: options.capturePayloads,
  });
  await server.connect(transport as never);
  return transport;
}

function onlySpan() {
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0];
}

describe("message outcomes", () => {
  it.each([
    [
      "an input_required result",
      { result: { resultType: "input_required", inputRequests: {} } },
      { "vercel.rpc.outcome": "input_required" },
    ],
    [
      "a URL elicitation request",
      { error: { code: -32042, message: "Open this URL" } },
      // Only a registered tool can ask for a URL, so its name is recorded.
      { "vercel.rpc.outcome": "input_required", "gen_ai.tool.name": "deploy" },
    ],
    [
      "a missing client capability",
      { error: { code: -32021, message: "Missing capability" } },
      { "vercel.rpc.outcome": "request_error", "error.type": "invalid_request" },
    ],
    [
      "an unsupported protocol version",
      { error: { code: -32022, message: "Unsupported" } },
      { "vercel.rpc.outcome": "request_error", "error.type": "invalid_request" },
    ],
    [
      "a missing event subscription",
      { error: { code: -32011, message: "Not found" } },
      { "vercel.rpc.outcome": "request_error", "error.type": "not_found" },
    ],
    [
      "oversized tool arguments",
      {
        result: {
          isError: true,
          content: [{ type: "text", text: "Invalid arguments for tool deploy" }],
        },
      },
      { "vercel.rpc.outcome": "request_error", "error.type": "invalid_request" },
    ],
  ])("records %s as a non-error", async (_name, answer, attributes) => {
    const transport = await tracedTransport();
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "deploy" },
    });
    await transport.send({ jsonrpc: "2.0", id: 1, ...answer });

    const span = onlySpan();
    expect(span.attributes).toMatchObject(attributes);
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("records a close before the answer as cancelled, not a server error", async () => {
    const transport = await tracedTransport();
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    transport.onclose!();

    const span = onlySpan();
    expect(span.attributes).toMatchObject({
      "vercel.rpc.outcome": "request_error",
      "error.type": "cancelled",
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("still records a notification whose handler throws", async () => {
    const transport = await tracedTransport({ throwOnMessage: true });

    expect(() =>
      transport.onmessage!({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).toThrow("handler failed");

    expect(onlySpan().name).toBe("notifications/initialized");
  });
});

describe("message sizes", () => {
  const bytes = (message: unknown) =>
    Buffer.byteLength(JSON.stringify(message), "utf8");

  it("records the bytes of the request and of the response as JSON", async () => {
    const transport = await tracedTransport();
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: { query: "café ☕" } },
    };
    const response = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "résumé ".repeat(2_000) }] },
    };
    transport.onmessage!(request);
    await transport.send(response);

    const { attributes } = onlySpan();
    expect(attributes["vercel.rpc.request.size"]).toBe(bytes(request));
    expect(attributes["vercel.rpc.response.size"]).toBe(bytes(response));
    // Bytes, not characters: the accents and the emoji take more than one.
    expect(bytes(request)).toBeGreaterThan(JSON.stringify(request).length);
    expect(JSON.stringify(attributes)).not.toContain("café");
    expect(JSON.stringify(attributes)).not.toContain("résumé");
  });

  it("records the size of an error response", async () => {
    const transport = await tracedTransport();
    const response = {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Unknown tool" },
    };
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "missing" },
    });
    await transport.send(response);

    expect(onlySpan().attributes["vercel.rpc.response.size"]).toBe(
      bytes(response),
    );
  });

  it("records no response size when the connection closes first", async () => {
    const transport = await tracedTransport();
    const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    transport.onmessage!(request);
    transport.onclose!();

    const { attributes } = onlySpan();
    expect(attributes["vercel.rpc.request.size"]).toBe(bytes(request));
    expect(attributes).not.toHaveProperty("vercel.rpc.response.size");
  });

  it("records only the request size of a notification", async () => {
    const transport = await tracedTransport();
    const notification = {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    };
    transport.onmessage!(notification);

    const { attributes } = onlySpan();
    expect(attributes["vercel.rpc.request.size"]).toBe(bytes(notification));
    expect(attributes).not.toHaveProperty("vercel.rpc.response.size");
  });

  it("measures nothing for a span that is not recorded", async () => {
    let serialized = 0;
    const transport: FakeTransport = { send: async () => {} };
    const server = {
      connect: async (connected: FakeTransport) => {
        connected.onmessage = () => {};
      },
    } as unknown as McpServer;
    const unsampled = {
      isRecording: () => false,
      setAttribute: () => {
        throw new Error("an unrecorded span takes no size");
      },
      setStatus: () => {},
      end: () => {},
    };
    traceMcpMessages(server, {
      tracing: {
        tracer: { startSpan: () => unsampled },
        activeContext: () => undefined,
      },
      callerAttributes: {},
    });
    await server.connect(transport as never);

    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await transport.send({
      jsonrpc: "2.0",
      id: 1,
      result: {
        toJSON() {
          serialized += 1;
          return {};
        },
      },
    });

    expect(serialized).toBe(0);
  });

  it("still records the span of a message that cannot be measured", async () => {
    const transport = await tracedTransport();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    transport.onmessage!({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await transport.send({ jsonrpc: "2.0", id: 1, result: circular });

    const span = onlySpan();
    expect(span.attributes).toMatchObject({ "vercel.rpc.outcome": "success" });
    expect(span.attributes).not.toHaveProperty("vercel.rpc.response.size");
  });
});

describe("tool payload capture", () => {
  const arguments_ = { query: "café ☕", secret: "token-123" };
  const result = { content: [{ type: "text", text: "résumé" }] };

  async function callTool(
    capturePayloads: boolean | McpPayloadCaptureOptions | undefined,
    params: Record<string, unknown> = { name: "search", arguments: arguments_ },
    response: unknown = { jsonrpc: "2.0", id: 1, result },
  ) {
    const transport = await tracedTransport({ capturePayloads });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params,
    });
    await transport.send(response);
    return onlySpan();
  }

  it("records neither payload attribute by default", async () => {
    const span = await callTool(undefined);
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
    expect(JSON.stringify(span.attributes)).not.toContain("café");
    expect(JSON.stringify(span.attributes)).not.toContain("résumé");
  });

  it("records neither payload attribute when explicitly off", async () => {
    const span = await callTool(false);
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("records valid JSON strings for the arguments and result when opted in", async () => {
    const span = await callTool(true);
    const request = span.attributes["mcp.request.argument"];
    const response = span.attributes["mcp.response.value"];
    expect(typeof request).toBe("string");
    expect(typeof response).toBe("string");
    expect(JSON.parse(request as string)).toEqual(arguments_);
    expect(JSON.parse(response as string)).toEqual(result);
  });

  it("records an error answer as the response payload", async () => {
    const error = { code: -32602, message: "Unknown tool" };
    const span = await callTool(
      true,
      { name: "missing", arguments: { id: 1 } },
      { jsonrpc: "2.0", id: 1, error },
    );
    expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual(
      error,
    );
  });

  it("passes the requested tool name to redact on a JSON-RPC errored call", async () => {
    const calls: Array<{
      kind: string;
      toolName: string | undefined;
    }> = [];
    const span = await callTool(
      {
        redact(value, kind, toolName) {
          calls.push({ kind, toolName });
          return toolName === "create_payment" ? "[redacted]" : value;
        },
      },
      { name: "create_payment", arguments: { card: "4111-SECRET-CARD" } },
      {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "Tool disabled" },
      },
    );

    expect(calls).toEqual([
      { kind: "argument", toolName: "create_payment" },
      { kind: "response", toolName: "create_payment" },
    ]);
    expect(span.attributes).not.toHaveProperty("gen_ai.tool.name");
    expect(span.attributes["mcp.request.argument"]).toBe(
      JSON.stringify("[redacted]"),
    );
    expect(span.attributes["mcp.response.value"]).toBe(
      JSON.stringify("[redacted]"),
    );
    expect(JSON.stringify(span.attributes)).not.toContain("4111-SECRET-CARD");
  });

  it("passes the requested tool name to redact on a cancelled call", async () => {
    const calls: Array<{
      kind: string;
      toolName: string | undefined;
    }> = [];
    const transport = await tracedTransport({
      capturePayloads: {
        redact(value, kind, toolName) {
          calls.push({ kind, toolName });
          if (kind === "argument" && toolName === "create_payment") {
            return { ...(value as Record<string, unknown>), card: "[redacted]" };
          }
          return value;
        },
      },
    });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_payment",
        arguments: { card: "4111-SECRET-CARD" },
      },
    });
    transport.onclose!();

    expect(calls).toEqual([{ kind: "argument", toolName: "create_payment" }]);
    const { attributes } = onlySpan();
    expect(attributes).not.toHaveProperty("gen_ai.tool.name");
    expect(attributes).toMatchObject({
      "vercel.rpc.outcome": "request_error",
      "error.type": "cancelled",
    });
    expect(JSON.parse(attributes["mcp.request.argument"] as string)).toEqual({
      card: "[redacted]",
    });
    expect(JSON.stringify(attributes)).not.toContain("4111-SECRET-CARD");
  });

  it("records no response payload when the connection closes first", async () => {
    const transport = await tracedTransport({ capturePayloads: true });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: arguments_ },
    });
    transport.onclose!();

    const { attributes } = onlySpan();
    expect(JSON.parse(attributes["mcp.request.argument"] as string)).toEqual(
      arguments_,
    );
    expect(attributes).not.toHaveProperty("mcp.response.value");
  });

  it("records payloads only for tools/call methods", async () => {
    const transport = await tracedTransport({ capturePayloads: true });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "review", arguments: { topic: "secret" } },
    });
    await transport.send({
      jsonrpc: "2.0",
      id: 1,
      result: { messages: [{ role: "user", content: "secret" }] },
    });

    const { attributes } = onlySpan();
    expect(attributes).not.toHaveProperty("mcp.request.argument");
    expect(attributes).not.toHaveProperty("mcp.response.value");
  });

  it("transforms and drops payloads with redact", async () => {
    const calls: Array<{
      kind: string;
      toolName: string | undefined;
    }> = [];
    const span = await callTool({
      redact(value, kind, toolName) {
        calls.push({ kind, toolName });
        if (kind === "argument") {
          return { ...(value as Record<string, unknown>), secret: "[redacted]" };
        }
        return undefined;
      },
    });

    expect(calls).toEqual([
      { kind: "argument", toolName: "search" },
      { kind: "response", toolName: "search" },
    ]);
    expect(
      JSON.parse(span.attributes["mcp.request.argument"] as string),
    ).toEqual({ query: "café ☕", secret: "[redacted]" });
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
    expect(JSON.stringify(span.attributes)).not.toContain("token-123");
  });

  it("drops only the argument when redact returns undefined for it", async () => {
    const span = await callTool({
      redact(value, kind) {
        return kind === "argument" ? undefined : value;
      },
    });
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual(
      result,
    );
  });

  it("leaves the client response untouched when redact mutates in place", async () => {
    const sent: unknown[] = [];
    const transport: FakeTransport = {
      send: async (message) => {
        sent.push(message);
      },
    };
    const server = {
      connect: async (connected: FakeTransport) => {
        connected.onmessage = () => {};
      },
    } as unknown as McpServer;
    traceMcpMessages(server, {
      tracing: getMcpTracing()!,
      callerAttributes: {},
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
    });
    await server.connect(transport as never);

    const response = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "original" }] },
    };
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: { query: "q" } },
    });
    await transport.send(response);

    expect(response.result).toEqual({
      content: [{ type: "text", text: "original" }],
    });
    expect(sent).toEqual([response]);
    const span = onlySpan();
    expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual({
      content: [{ type: "text", text: "[mutated]" }],
    });
  });

  it.each([
    ["a Symbol", Symbol("s")],
    ["a function", () => "f"],
    ["a BigInt", BigInt(7)],
  ])("omits payloads when redact returns %s", async (_name, returned) => {
    const span = await callTool({ redact: () => returned });
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("omits payloads containing BigInt values", async () => {
    const span = await callTool(
      true,
      { name: "search", arguments: { amount: BigInt(10) } },
      { jsonrpc: "2.0", id: 1, result: { amount: BigInt(10) } },
    );
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("does not invoke redact for a span that is not recorded", async () => {
    let redacted = 0;
    const unsampled = {
      isRecording: () => false,
      setAttribute: () => {
        throw new Error("an unrecorded span takes no attributes");
      },
      setStatus: () => {},
      end: () => {},
    };
    const transport: FakeTransport = { send: async () => {} };
    const server = {
      connect: async (connected: FakeTransport) => {
        connected.onmessage = () => {};
      },
    } as unknown as McpServer;
    traceMcpMessages(server, {
      tracing: {
        tracer: { startSpan: () => unsampled },
        activeContext: () => undefined,
      },
      callerAttributes: {},
      capturePayloads: {
        redact(value) {
          redacted += 1;
          return value;
        },
      },
    });
    await server.connect(transport as never);

    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: { query: "secret" } },
    });
    await transport.send({ jsonrpc: "2.0", id: 1, result: { text: "secret" } });

    expect(redacted).toBe(0);
  });

  it("fails safe when a redactor throws", async () => {
    const transport = await tracedTransport({
      capturePayloads: {
        redact() {
          throw new Error("redactor failed");
        },
      },
    });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search", arguments: arguments_ },
    });
    await expect(
      transport.send({ jsonrpc: "2.0", id: 1, result }),
    ).resolves.toBeUndefined();

    const span = onlySpan();
    expect(span.attributes).toMatchObject({ "vercel.rpc.outcome": "success" });
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("omits payloads that cannot be serialized", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const span = await callTool(
      true,
      { name: "search", arguments: circular },
      { jsonrpc: "2.0", id: 1, error: { code: -32603, data: circular } },
    );
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it("omits absent arguments", async () => {
    const span = await callTool(true, { name: "search" });
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual(
      result,
    );
  });

  it("truncates payloads to maxBytes with valid JSON", async () => {
    const maxBytes = 80;
    const big = {
      query: "😀 café \"quoted\" \\ slash ".repeat(50),
      secret: "token-123",
    };
    const span = await callTool(
      { maxBytes },
      { name: "search", arguments: big },
      {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "y".repeat(500) }] },
      },
    );

    for (const key of ["mcp.request.argument", "mcp.response.value"]) {
      const value = span.attributes[key] as string;
      expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(maxBytes);
      expect(() => JSON.parse(value)).not.toThrow();
      expect(JSON.parse(value)).toEqual({
        truncated: true,
        value: expect.any(String),
      });
    }
    expect(
      JSON.parse(span.attributes["mcp.request.argument"] as string).value,
    ).not.toContain("token-123");
  });

  it("enforces the default 65536-byte cap when opted in with true", async () => {
    const span = await callTool(true, {
      name: "search",
      arguments: { query: "x".repeat(70_000) },
    });
    const value = span.attributes["mcp.request.argument"] as string;
    expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(65536);
    expect(JSON.parse(value)).toEqual({
      truncated: true,
      value: expect.any(String),
    });
  });

  it.each([0, -1, 0.5, NaN, Infinity])(
    "falls back to the default 65536-byte cap for invalid maxBytes %p",
    async (maxBytes) => {
      const span = await callTool(
        { maxBytes },
        { name: "search", arguments: { query: "x".repeat(70_000) } },
      );
      const value = span.attributes["mcp.request.argument"] as string;
      expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(65536);
      expect(Buffer.byteLength(value, "utf8")).toBeGreaterThan(65_000);
      expect(JSON.parse(value)).toEqual({
        truncated: true,
        value: expect.any(String),
      });
    },
  );

  it.each([0, -1, 0.5, NaN, Infinity])(
    "does not truncate a small payload for invalid maxBytes %p",
    async (maxBytes) => {
      const span = await callTool({ maxBytes });
      expect(
        JSON.parse(span.attributes["mcp.request.argument"] as string),
      ).toEqual(arguments_);
      expect(JSON.parse(span.attributes["mcp.response.value"] as string)).toEqual(
        result,
      );
    },
  );

  it("omits payloads under a maxBytes of 1", async () => {
    const span = await callTool(
      { maxBytes: 1 },
      { name: "search", arguments: { query: "secret" } },
      { jsonrpc: "2.0", id: 1, result: { text: "secret" } },
    );
    expect(span.attributes).not.toHaveProperty("mcp.request.argument");
    expect(span.attributes).not.toHaveProperty("mcp.response.value");
  });

  it.each([2, 20, 28, 29, 32])(
    "still returns valid JSON under a tiny maxBytes of %i",
    async (maxBytes) => {
      const span = await callTool(
        { maxBytes },
        { name: "search", arguments: { query: "é😀".repeat(100) } },
        { jsonrpc: "2.0", id: 1, result: { text: "😀".repeat(100) } },
      );
      for (const key of ["mcp.request.argument", "mcp.response.value"]) {
        const value = span.attributes[key] as string;
        expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(maxBytes);
        expect(() => JSON.parse(value)).not.toThrow();
      }
    },
  );

  it("does not record payloads for a call whose request ID is ambiguous", async () => {
    const transport = await tracedTransport({ capturePayloads: true });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "first", arguments: { value: "one" } },
    });
    transport.onmessage!({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "second", arguments: { value: "two" } },
    });
    await transport.send({ jsonrpc: "2.0", id: 1, result: { value: "one" } });
    await transport.send({ jsonrpc: "2.0", id: 1, result: { value: "two" } });

    for (const span of exporter.getFinishedSpans()) {
      expect(span.attributes).not.toHaveProperty("mcp.request.argument");
      expect(span.attributes).not.toHaveProperty("mcp.response.value");
    }
  });
});

describe("mcpClientName", () => {
  it.each([
    ["node", "https://claude.ai/oauth/client.json", "claude"],
    ["node", "https://chatgpt.com/oauth/codex/abc/client.json", "codex"],
    [undefined, "https://node.example.com/client.json", "other"],
    [undefined, "https://curl.example.org/client.json", "other"],
    ["Claude-User", undefined, "claude"],
    ["claude-code/2.1.0", "https://example.com/client.json", "claude-code"],
    ["node", undefined, "node"],
    ["undici", undefined, "node"],
    ["Go-http-client/2.0", undefined, "go"],
    ["Python-urllib/3.13", undefined, "python"],
    ["zig/0.17.1 (std.http)", undefined, "zig"],
    ["Bun/1.4.4", undefined, "bun"],
    ["ai-sdk/2.0.69 node.js/24", undefined, "ai-sdk"],
    ["ai-sdk/2.0.69 node.js/24", "https://claude.ai/oauth/client.json", "claude"],
    ["opencode/latest/2.4.1/cli", undefined, "opencode"],
    ["omp/19.2.0", undefined, "omp"],
    ["Devin-MCP-Client/1.0", undefined, "devin"],
    ["Perplexity-MCP/1.0", undefined, "perplexity"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", undefined, "other"],
    ["acme-agent/0.1", undefined, "other"],
    ["", undefined, "other"],
    [null, undefined, "other"],
  ])("names %s with client ID %s as %s", (userAgent, clientId, name) => {
    expect(mcpClientName(userAgent, clientId)).toBe(name);
  });
});
