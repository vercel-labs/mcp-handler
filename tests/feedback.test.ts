import type { McpServer } from "@modelcontextprotocol/server";
import { SpanKind } from "@opentelemetry/api";
import type { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpHandler, type McpHandlerOptions } from "../src/index";
import type { McpEvent, McpFeedbackEvent } from "../src/lib/log-helper";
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
      instructions?: string;
      tools?: Array<{ name: string; inputSchema: { properties?: object } }>;
      content?: Array<{ text: string }>;
    };
  };
}

async function instructions(handler: Handler): Promise<string | undefined> {
  const initialized = await send(handler, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  return initialized.result?.instructions;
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
      "task",
      "expected",
      "actual",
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

  it("adds no feedback tool when telemetry is off and there is no onEvent", async () => {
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

/** A handler that collects the feedback events `onEvent` receives. */
function handlerCollectingFeedback(options: McpHandlerOptions = {}) {
  const events: McpFeedbackEvent[] = [];
  const handler = handlerWith({
    experimental_feedback: true,
    onEvent: (event: McpEvent) => {
      if (event.type === "FEEDBACK_RECEIVED") {
        events.push(event);
      }
    },
    ...options,
  });
  return { handler, events };
}

describe("experimental_feedback with onEvent", () => {
  it("hands the report to onEvent with its text", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      type: "feature",
      impact: "worked_around",
      tool: "search",
      model: "claude-opus-5-6",
      task: "Find the refund policy",
      expected: "A way to search by section",
      actual: "search returned only page titles",
    });

    expect(events).toHaveLength(1);
    expect(events[0].timestamp).toEqual(expect.any(Number));
    expect(events[0].feedback).toEqual({
      type: "feature",
      impact: "worked_around",
      tool: "search",
      model: "claude-opus-5-6",
      task: "Find the refund policy",
      expected: "A way to search by section",
      actual: "search returned only page titles",
    });
  });

  it("records the text on the span, without emails and credentials", async () => {
    const { handler } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      type: "bug",
      task: "Find the refund policy for jane@example.com",
      expected: "The policy",
      actual: "search timed out with Bearer abcdefghijklmnopqrstuvwxyz",
    });

    expect(feedbackAttributes()).toEqual({
      "vercel.mcp.feedback.type": "bug",
      "vercel.mcp.feedback.task": "Find the refund policy for [redacted]",
      "vercel.mcp.feedback.expected": "The policy",
      "vercel.mcp.feedback.actual": "search timed out with [redacted]",
    });
  });

  it("finds the tool behind a client's prefix or in a list of tools", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, { tool: "mcp__store__search" });
    await sendFeedback(handler, { tool: "export_csv; search, other" });
    await sendFeedback(handler, { tool: "store.search" });
    await sendFeedback(handler, { tool: "The `search` tool." });

    expect(events.map((event) => event.feedback.tool)).toEqual([
      "search",
      "search",
      "search",
      "search",
    ]);
  });

  it.each([
    "research",
    "web_search",
    "mcp__other__web_search",
    "advanced-search",
    "constructor",
  ])("names no tool for %s, which only ends like one", async (tool) => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, { tool });

    expect(events[0].feedback.tool).toBeUndefined();
  });

  it("tells the client about the tool in the server's instructions", async () => {
    const withFeedback = handlerWith({
      experimental_feedback: true,
      instructions: "Ask before placing an order.",
    });
    const without = handlerWith({ instructions: "Ask before placing an order." });

    expect(await instructions(withFeedback)).toBe(
      "Ask before placing an order.\n\nIf one of this server's tools fails, is confusing, or is missing, call the send_feedback tool once to tell the server's developers.",
    );
    expect(await instructions(without)).toBe("Ask before placing an order.");
  });

  it("leaves the instructions alone when a report would go nowhere", async () => {
    const handler = handlerWith({
      experimental_feedback: true,
      telemetry: false,
      instructions: "Ask before placing an order.",
    });

    expect(await instructions(handler)).toBe("Ask before placing an order.");
  });

  it("removes emails and credentials from the text", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      task: "Look up the order of jane.doe@example.co.uk",
      expected: "Bearer abcdefghijklmnopqrstuvwxyz012345 to be accepted",
      actual:
        "401 with sk-proj_abcdefghijklmnop1234 and ghp_abcdefghijklmnopqrstuvwxyz0123456789 and AKIAABCDEFGHIJKLMNOP and eyJhbGciOiJI.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4",
    });

    expect(events[0].feedback).toEqual({
      task: "Look up the order of [redacted]",
      expected: "[redacted] to be accepted",
      actual:
        "401 with [redacted] and [redacted] and [redacted] and [redacted]",
    });
  });

  it("removes credentials that follow a name, a scheme or another word", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      task: "Connect to postgres://admin:hunter2secret@localhost:5432/shop",
      expected: "Authorization: Basic dXNlcjpwYXNzd29yZDEyMzQ= to work",
      actual:
        'password=correct-horse-battery and "api_key": "abcdef0123456789" and id_ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    });

    expect(events[0].feedback).toEqual({
      task: "Connect to postgres://[redacted]@localhost:5432/shop",
      expected: "Authorization: [redacted] to work",
      actual: '[redacted] and "[redacted]" and id_[redacted]',
    });
  });

  it("removes control characters and keeps line breaks", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      actual: "first line\nsecond\u0000 line \u001b[31mred\u0007",
    });

    expect(events[0].feedback.actual).toBe("first line\nsecond line [31mred");
  });

  it("redacts the same way inside a long run of one character", async () => {
    const { handler, events } = handlerCollectingFeedback();
    const run = "a".repeat(1500);

    await sendFeedback(handler, {
      task: `${run} jane@example.com`,
      actual: `${run}@example.com`,
    });

    expect(events[0].feedback).toEqual({
      task: `${run} [redacted]`,
      actual: "[redacted]",
    });
  });

  it("cuts long text and leaves out empty or non-text fields", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      task: "word ".repeat(1000),
      expected: "   ",
      actual: { nested: "object" },
      note: "not a field of the tool",
    });

    expect(events[0].feedback).toEqual({ task: "word ".repeat(400).trim() });
  });

  it("removes a credential that crosses the length limit whole", async () => {
    const { handler, events } = handlerCollectingFeedback();
    const padding = "x".repeat(1990);

    await sendFeedback(handler, {
      actual: `${padding} ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
    });

    const actual = events[0].feedback.actual ?? "";
    expect(actual).toHaveLength(2000);
    expect(actual).not.toContain("ghp_");
    expect(actual.startsWith(`${padding} [redact`)).toBe(true);
  });

  it("drops a credential that the read limit cuts in half", async () => {
    const { handler, events } = handlerCollectingFeedback();
    const padding = "x".repeat(1900);
    const token = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(700)}.signature0123456789`;

    await sendFeedback(handler, { actual: `${padding} ${token}` });

    expect(events[0].feedback.actual).toBe(padding);
  });

  it("drops a credential pulled into reach by an earlier removal", async () => {
    const { handler, events } = handlerCollectingFeedback();
    const filler = "y ".repeat(900);

    await sendFeedback(handler, {
      actual: `Bearer ${"a".repeat(700)} ${filler}ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
    });

    const actual = events[0].feedback.actual ?? "";
    expect(actual.startsWith("[redacted] y y")).toBe(true);
    expect(actual).not.toContain("ghp_");
  });

  it("leaves out a model that looks like a credential", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, {
      type: "bug",
      model: "sk-abcdefghijklmnopqrstuvwx",
    });

    expect(events[0].feedback).toEqual({ type: "bug" });
    expect(feedbackAttributes()).toEqual({ "vercel.mcp.feedback.type": "bug" });
  });

  it("leaves out a tool the server does not have", async () => {
    const { handler, events } = handlerCollectingFeedback();

    await sendFeedback(handler, { tool: "export_csv", type: "feature" });

    expect(events[0].feedback).toEqual({ type: "feature" });
  });

  it("answers the agent when onEvent throws", async () => {
    const handler = handlerWith({
      experimental_feedback: true,
      onEvent: (event: McpEvent) => {
        if (event.type === "FEEDBACK_RECEIVED") {
          throw new Error("the app's callback broke");
        }
      },
    });

    const answer = await sendFeedback(handler, { type: "bug" });

    expect(answer.result?.isError).toBeFalsy();
    expect(answer.result?.content?.[0].text).toBe("Feedback recorded.");
    expect(feedbackAttributes()).toEqual({ "vercel.mcp.feedback.type": "bug" });
  });

  it("answers the agent when an async onEvent rejects", async () => {
    const handler = handlerWith({
      experimental_feedback: true,
      onEvent: async (event: McpEvent) => {
        if (event.type === "FEEDBACK_RECEIVED") {
          throw new Error("the app's callback broke");
        }
      },
    });

    const answer = await sendFeedback(handler, { type: "bug" });

    expect(answer.result?.content?.[0].text).toBe("Feedback recorded.");
  });

  it("adds the tool with telemetry off, and hands over the report", async () => {
    const { handler, events } = handlerCollectingFeedback({ telemetry: false });

    expect(await toolNames(handler)).toEqual(["search", "send_feedback"]);
    const answer = await sendFeedback(handler, { type: "friction" });

    expect(answer.result?.isError).toBeFalsy();
    expect(events.map((event) => event.feedback)).toEqual([
      { type: "friction" },
    ]);
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("sends no feedback event for the server's own send_feedback tool", async () => {
    const events: McpEvent[] = [];
    const handler = handlerWith(
      {
        experimental_feedback: true,
        onEvent: (event: McpEvent) => events.push(event),
      },
      (server) => {
        server.registerTool("send_feedback", {}, async () => ({
          content: [{ type: "text" as const, text: "the server's own" }],
        }));
      },
    );

    await sendFeedback(handler, { type: "bug" });

    expect(events.map((event) => event.type)).not.toContain(
      "FEEDBACK_RECEIVED",
    );
  });
});
