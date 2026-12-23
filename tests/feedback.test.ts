import type { McpServer } from "@modelcontextprotocol/server";
import { SpanKind } from "@opentelemetry/api";
import type { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpHandler, type McpHandlerOptions } from "../src/index";
import { registerTestTracing } from "./tracing";

let exporter: InMemorySpanExporter;
let shutdown: () => Promise<void>;

beforeEach(() => {
  ({ exporter, shutdown } = registerTestTracing());
});

afterEach(async () => {
  await shutdown();
});

type Handler = (req: Request) => Promise<Response>;

/** A server with one tool of its own, `search`. */
function handlerWith(
  options: McpHandlerOptions,
  initialize?: (server: McpServer) => void,
): Handler {
  return createMcpHandler((server: McpServer) => {
    server.registerTool("search", {}, async () => ({
      content: [{ type: "text" as const, text: "found" }],
    }));
    initialize?.(server);
  }, options);
}

async function send(handler: Handler, method: string, params?: object) {
  const response = await handler(
    new Request("https://example.com/api/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    }),
  );
  const text = await response.text();
  const line = text.split("\n").find((entry) => entry.startsWith("data:"));
  return JSON.parse(line ? line.slice("data:".length) : text) as {
    result?: {
      isError?: boolean;
      tools?: Array<{ name: string; inputSchema: { properties?: object } }>;
      content?: Array<{ text: string }>;
    };
  };
}

function sendFeedback(handler: Handler, report: unknown) {
  return send(handler, "tools/call", {
    name: "send_feedback",
    arguments: report,
  });
}

async function toolNames(handler: Handler): Promise<string[]> {
  const listed = await send(handler, "tools/list");
  return (listed.result?.tools ?? []).map((tool) => tool.name);
}

/** The `vercel.mcp.feedback.*` attributes of the one MCP span written. */
function feedbackAttributes(): Record<string, unknown> {
  const spans = exporter
    .getFinishedSpans()
    .filter((span) => span.kind === SpanKind.SERVER);
  expect(spans).toHaveLength(1);
  return Object.fromEntries(
    Object.entries(spans[0].attributes).filter(([key]) =>
      key.startsWith("vercel.mcp.feedback."),
    ),
  );
}

describe("experimental_feedback", () => {
  it("lists no feedback tool unless it is turned on", async () => {
    expect(await toolNames(handlerWith({}))).toEqual(["search"]);
  });

  it("lists the feedback tool after the server's own tools", async () => {
    const handler = handlerWith({ experimental_feedback: true });

    const listed = await send(handler, "tools/list");

    const tools = listed.result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual(["search", "send_feedback"]);
    expect(Object.keys(tools[1].inputSchema.properties ?? {})).toEqual([
      "type",
      "impact",
      "tool",
      "model",
    ]);
  });

  it("records a report on the call's span", async () => {
    const handler = handlerWith({ experimental_feedback: true });

    const answer = await sendFeedback(handler, {
      type: "bug",
      impact: "blocked",
      tool: "search",
      model: "claude-opus-5-6",
    });

    expect(answer.result?.isError).toBeFalsy();
    expect(answer.result?.content?.[0].text).toBe("Feedback recorded.");
    expect(feedbackAttributes()).toEqual({
      "vercel.mcp.feedback.type": "bug",
      "vercel.mcp.feedback.impact": "blocked",
      "vercel.mcp.feedback.tool": "search",
      "vercel.mcp.feedback.model": "claude-opus-5-6",
    });
    const [span] = exporter.getFinishedSpans();
    expect(span.attributes["gen_ai.tool.name"]).toBe("send_feedback");
    expect(span.attributes["vercel.rpc.outcome"]).toBe("success");
  });

  it("leaves out values that are not bounded, without failing the call", async () => {
    const handler = handlerWith({ experimental_feedback: true });

    const answer = await sendFeedback(handler, {
      type: "complaint",
      impact: "blocked",
      tool: "a tool the server does not have",
      model: "a model name with spaces and a user@example.com",
      note: "The user's order 1234 could not be found",
    });

    expect(answer.result?.isError).toBeFalsy();
    expect(feedbackAttributes()).toEqual({
      "vercel.mcp.feedback.impact": "blocked",
    });
  });

  it("accepts a report with no arguments", async () => {
    const handler = handlerWith({ experimental_feedback: true });

    const answer = await sendFeedback(handler, undefined);

    expect(answer.result?.isError).toBeFalsy();
    expect(feedbackAttributes()).toEqual({});
  });

  it("can name a tool registered after another", async () => {
    const handler = handlerWith({ experimental_feedback: true }, (server) => {
      server.registerTool("fetch_page", {}, async () => ({
        content: [{ type: "text" as const, text: "page" }],
      }));
    });

    await sendFeedback(handler, { tool: "fetch_page" });

    expect(feedbackAttributes()).toEqual({
      "vercel.mcp.feedback.tool": "fetch_page",
    });
  });

  it("keeps a tool of the server's own named send_feedback", async () => {
    const handler = handlerWith({ experimental_feedback: true }, (server) => {
      server.registerTool("send_feedback", {}, async () => ({
        content: [{ type: "text" as const, text: "the server's own" }],
      }));
    });

    expect(await toolNames(handler)).toEqual(["search", "send_feedback"]);
    exporter.reset();

    const answer = await sendFeedback(handler, { type: "bug" });

    expect(answer.result?.content?.[0].text).toBe("the server's own");
    expect(feedbackAttributes()).toEqual({});
  });

  it("keeps serving when a tool is renamed to send_feedback", async () => {
    const handler = handlerWith({ experimental_feedback: true }, (server) => {
      server
        .registerTool("report", {}, async () => ({
          content: [{ type: "text" as const, text: "mine" }],
        }))
        .update({ name: "send_feedback" });
    });

    expect(await toolNames(handler)).toEqual(["search", "send_feedback"]);
    const result = await sendFeedback(handler, { type: "bug" });
    expect(result.result?.content?.[0]?.text).toBe("mine");
  });

  it("adds no feedback tool when telemetry is off", async () => {
    const handler = handlerWith({
      experimental_feedback: true,
      telemetry: false,
    });

    expect(await toolNames(handler)).toEqual(["search"]);
  });

  it("adds no feedback tool without a tracer provider", async () => {
    await shutdown();
    const handler = handlerWith({ experimental_feedback: true });

    expect(await toolNames(handler)).toEqual(["search"]);
  });
});
