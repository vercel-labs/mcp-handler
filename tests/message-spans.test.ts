import type { McpServer } from "@modelcontextprotocol/server";
import { SpanStatusCode } from "@opentelemetry/api";
import type { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpClientName } from "../src/telemetry/attributes";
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
  options: { throwOnMessage?: boolean } = {},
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
      updateName: () => {},
      setAttributes: () => {},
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
