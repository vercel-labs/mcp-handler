import type {
  JSONRPCMessage,
  McpServer,
  RequestId,
} from "@modelcontextprotocol/server";
import {
  knownMcpMethod,
  protocolVersion,
  rpcErrorOutcome,
  VERCEL_RPC_ATTRIBUTES,
} from "./attributes";
import {
  SPAN_KIND_SERVER,
  SPAN_STATUS_ERROR,
  type Attributes,
  type McpTracing,
  type SpanContext,
} from "./otel-api";
import type { McpPayloadCaptureOptions } from "./index";
import { clientTraceFrom, clientTraceLinks } from "./trace-context";

/**
 * One `SERVER` span that sets `mcp.method.name` per MCP request or
 * notification the server handles, as the OpenTelemetry MCP semantic
 * conventions describe. Vercel counts exactly those spans as MCP messages, so
 * a message must never get two of them, or none.
 *
 * HTTP requests that never become a message (rejected at auth, a `GET`, an
 * unparseable body, a JSON-RPC response from the client) never reach the
 * transport's `onmessage`, so they get no span. Neither does
 * `subscriptions/listen`, which the SDK serves without connecting the server.
 */

type InboundMessage = {
  method: string;
  id?: RequestId;
  /** The tool or prompt the request names, as the client sent it. */
  name?: unknown;
  /**
   * Another pending message has the same ID, so answers can't be matched to
   * their message: the client's names are never recorded for either.
   */
  ambiguous: boolean;
  /** The protocol revision the message's envelope names (2026-07-28). */
  protocolVersion?: string;
  /** The client's trace, from `params._meta.traceparent`. */
  clientTrace?: SpanContext;
  /** Why the tool failed, as the tool reported with `experimental_setToolOutcome`. */
  reportedFailure?: ToolFailure;
  /** The message itself, kept only to measure it if its span is recorded. */
  received: JSONRPCMessage;
  startTime: number;
  parentContext: unknown;
};

/** A failed tool call's outcome, as the tool itself classified it. */
export type ToolFailure = {
  outcome: "api_error" | "tool_error" | "execution_failure" | "request_error";
  errorType: string;
};

/**
 * Attaches a tool's own failure outcome to the pending call with this request
 * ID. Returns `false` when there is no single such call.
 */
export type ToolFailureReporter = (
  requestId: RequestId,
  failure: ToolFailure,
) => boolean;

type Answer = Extract<JSONRPCMessage, { id: RequestId }> & {
  result?: {
    isError?: unknown;
    protocolVersion?: unknown;
    content?: unknown;
    resultType?: unknown;
  };
  error?: { code?: unknown };
};

/** The attribute that names what a method acts on. */
const TARGET_ATTRIBUTES: Record<string, string> = {
  "tools/call": "gen_ai.tool.name",
  "prompts/get": "gen_ai.prompt.name",
};

/** OpenLLMetry's attribute keys for MCP tool arguments and results. */
const PAYLOAD_ATTRIBUTES = {
  argument: "mcp.request.argument",
  response: "mcp.response.value",
} as const;

/** Default cap for one captured payload, in UTF-8 bytes. */
const DEFAULT_MAX_PAYLOAD_BYTES = 65536;

const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const MAX_REQUEST_ID_LENGTH = 128;
type MessageOutcome = {
  outcome: "success" | "input_required" | ToolFailure["outcome"];
  errorType?: string;
};

/** Outcomes that are the server's own failures, so the span is an error. */
const SERVER_FAILURES = new Set<string>([
  "execution_failure",
  "api_error",
  "tool_error",
]);

/** JSON-RPC `-32042`: the tool needs the user to open a URL first. */
const URL_ELICITATION_REQUIRED = -32042;

/**
 * The message's outcome from its answer: the JSON-RPC response, `'closed'`
 * when the connection closed before one was sent, or none for a notification.
 */
function outcomeOf(
  message: InboundMessage,
  answer: Answer | "closed" | undefined,
): MessageOutcome {
  const { method } = message;
  if (answer === undefined) {
    return { outcome: "success" };
  }
  if (answer === "closed") {
    // `mcp-handler` never closes a transport with requests still waiting, so a
    // close before the answer is the client going away: an aborted request, or
    // a response stream it cancelled without aborting. A server that crashes
    // or times out writes no span at all.
    return { outcome: "request_error", errorType: "cancelled" };
  }
  if (answer.error) {
    // A tool waiting on the user is not a failure, as with `input_required`.
    if (answer.error.code === URL_ELICITATION_REQUIRED) {
      return { outcome: "input_required" };
    }
    return rpcErrorOutcome(answer.error.code);
  }
  // On 2026-07-28, a tool, prompt or resource that needs more input answers
  // with an `input_required` result, and the client calls again with it.
  if (answer.result?.resultType === "input_required") {
    return { outcome: "input_required" };
  }
  // The SDK answers a tool handler that throws with an `isError` result too,
  // so a declared tool failure and a crash look the same here.
  const isFailedToolCall =
    method === "tools/call" && answer.result?.isError === true;
  if (!isFailedToolCall) {
    return { outcome: "success" };
  }
  // The tool knows why it failed better than its result text says.
  if (message.reportedFailure) {
    return message.reportedFailure;
  }
  if (isInputValidationError(answer.result?.content)) {
    return { outcome: "request_error", errorType: "invalid_request" };
  }
  return { outcome: "execution_failure", errorType: "internal_error" };
}

/**
 * The SDK answers arguments that fail a tool's input schema with an `isError`
 * result instead of a JSON-RPC error, starting with one of these. That is the
 * caller's mistake. A result that fails the output schema is the server's, so
 * it stays an execution failure. This depends on the SDK's wording: if it
 * changes, such calls fall back to execution failures.
 */
const INPUT_VALIDATION_PREFIXES = [
  "Input validation error:",
  "Invalid arguments for tool",
];

function isInputValidationError(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  const [first] = content as Array<{ type?: unknown; text?: unknown }>;
  const text = first?.type === "text" ? first.text : undefined;
  if (typeof text !== "string") {
    return false;
  }
  return INPUT_VALIDATION_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/**
 * Only a result, or a URL elicitation request, proves a tool or prompt name is
 * registered: the SDK answers an unknown one with `-32602` before any handler
 * runs, and only a registered handler can ask for a URL. Client-chosen names
 * are unbounded, so they are never recorded otherwise.
 */
function targetOf(
  message: InboundMessage,
  answer: Answer | "closed" | undefined,
): string | undefined {
  const provesTarget =
    typeof answer === "object" &&
    answer !== null &&
    ("result" in answer || answer.error?.code === URL_ELICITATION_REQUIRED);
  const namesTarget =
    message.method in TARGET_ATTRIBUTES && typeof message.name === "string";
  if (provesTarget && namesTarget && !message.ambiguous) {
    return message.name as string;
  }
  return undefined;
}

const utf8 = new TextEncoder();
// `Buffer` counts without allocating; edge runtimes have only `TextEncoder`.
const byteLength =
  typeof Buffer === "undefined"
    ? (text: string) => utf8.encode(text).length
    : (text: string) => Buffer.byteLength(text);

/**
 * Bytes of a JSON-RPC message serialized again as compact UTF-8 JSON: what it
 * weighs, not the exact bytes on the wire. OpenTelemetry names no attribute
 * for the size of an RPC or MCP message, and Vercel removes tool arguments and
 * results from spans before storing them, so the size has to be measured here.
 */
function jsonSize(message: unknown): number | undefined {
  try {
    return byteLength(JSON.stringify(message));
  } catch {
    return undefined;
  }
}

type PayloadOptions = {
  maxBytes: number;
  redact?: McpPayloadCaptureOptions["redact"];
};

/** Normalizes `capturePayloads` to its options, or `undefined` when off. */
function payloadOptionsOf(
  capturePayloads: boolean | McpPayloadCaptureOptions | undefined,
): PayloadOptions | undefined {
  if (capturePayloads === true) {
    return { maxBytes: DEFAULT_MAX_PAYLOAD_BYTES };
  }
  if (typeof capturePayloads !== "object" || capturePayloads === null) {
    return undefined;
  }
  const { maxBytes, redact } = capturePayloads;
  return {
    maxBytes:
      typeof maxBytes === "number" &&
      Number.isFinite(maxBytes) &&
      maxBytes >= 1
        ? Math.floor(maxBytes)
        : DEFAULT_MAX_PAYLOAD_BYTES,
    redact: typeof redact === "function" ? redact : undefined,
  };
}

/** Whether the last UTF-16 code unit is a high surrogate (a split pair). */
function endsWithHighSurrogate(text: string): boolean {
  if (text.length === 0) {
    return false;
  }
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * The largest prefix of `json` that fits in `maxBytes` UTF-8 bytes once
 * JSON-stringified and passed through `wrap`, without splitting a surrogate
 * pair.
 */
function largestFittingPrefix(
  json: string,
  maxBytes: number,
  wrap: (quoted: string) => string = (quoted) => quoted,
): string {
  let low = 0;
  let high = Math.min(json.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    let candidate = json.slice(0, mid);
    if (endsWithHighSurrogate(candidate)) {
      candidate = candidate.slice(0, -1);
    }
    if (byteLength(wrap(JSON.stringify(candidate))) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let raw = json.slice(0, low);
  if (endsWithHighSurrogate(raw)) {
    raw = raw.slice(0, -1);
  }
  return raw;
}

/** The largest valid JSON truncation that fits in `maxBytes` UTF-8 bytes. */
function truncatePayload(
  json: string,
  maxBytes: number,
): string | undefined {
  const wrapperStart = '{"truncated":true,"value":';
  const wrapperEnd = "}";
  const wrapperBytes = byteLength(wrapperStart) + byteLength(wrapperEnd);

  if (maxBytes < wrapperBytes + 2) {
    // Too small for the wrapper: keep as much of the payload's JSON text as
    // fits in a JSON string, if one fits at all.
    if (maxBytes < 2) {
      return undefined;
    }
    return JSON.stringify(largestFittingPrefix(json, maxBytes));
  }

  const raw = largestFittingPrefix(
    json,
    maxBytes,
    (quoted) => `${wrapperStart}${quoted}${wrapperEnd}`,
  );
  return `${wrapperStart}${JSON.stringify(raw)}${wrapperEnd}`;
}

/**
 * An isolated copy of `value` for the redactor to change, so a redactor that
 * mutates in place cannot rewrite the JSON-RPC response sent to the client.
 * `structuredClone` handles circular values; JSON cloning is the fallback, and
 * a value neither can copy is omitted. Throws when `value` cannot be copied.
 */
function cloneForRedact(value: unknown): unknown {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // Values `structuredClone` rejects (e.g. functions) may still serialize.
    }
  }
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError("payload is not JSON-serializable");
  }
  return JSON.parse(json);
}

/**
 * Serializes one captured payload to a bounded JSON string. Returns
 * `undefined` when the value cannot be serialized or the redactor drops it or
 * throws; capture must never break the tool call.
 */
function payloadAttribute(
  value: unknown,
  kind: "argument" | "response",
  toolName: string | undefined,
  options: PayloadOptions,
): string | undefined {
  let payload = value;
  if (options.redact) {
    try {
      payload = options.redact(cloneForRedact(value), kind, toolName);
    } catch {
      return undefined;
    }
  }
  if (payload === undefined) {
    return undefined;
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch {
    return undefined;
  }
  if (json === undefined) {
    return undefined;
  }
  if (byteLength(json) <= options.maxBytes) {
    return json;
  }
  return truncatePayload(json, options.maxBytes);
}

/** `params.arguments` of a `tools/call`, if the message carried the key. */
function toolArgumentsOf(message: InboundMessage): {
  present: boolean;
  value: unknown;
} {
  const params = (
    message.received as { params?: Record<string, unknown> | null }
  ).params;
  if (
    typeof params !== "object" ||
    params === null ||
    !("arguments" in params)
  ) {
    return { present: false, value: undefined };
  }
  return { present: true, value: params.arguments };
}

/** The result or error an answer carried, if it carried either. */
function toolResponseOf(answer: Answer): {
  present: boolean;
  value: unknown;
} {
  if (answer.error !== undefined) {
    return { present: true, value: answer.error };
  }
  if ("result" in answer) {
    return { present: true, value: answer.result };
  }
  return { present: false, value: undefined };
}

/**
 * The revision the message was served with: the one `initialize` negotiated,
 * or the one a 2026-07-28 envelope names.
 */
function protocolVersionOf(
  message: InboundMessage,
  answer: Answer | "closed" | undefined,
): string | undefined {
  if (message.method === "initialize") {
    const isResult = typeof answer === "object" && answer !== null;
    if (isResult) {
      return protocolVersion(answer.result?.protocolVersion);
    }
    return undefined;
  }
  return message.protocolVersion;
}

/**
 * Writes the message's span in one step once its outcome is known. A span held
 * open while the message is handled would be the first one recorded in an
 * unsampled trace, and `@vercel/otel` ends every other open span of a trace
 * when that one ends.
 *
 * `answer` is the JSON-RPC response, `'closed'` when the connection closed
 * before one was sent, and absent for a notification.
 */
function recordMessageSpan(
  context: TracedServer,
  message: InboundMessage,
  answer?: Answer | "closed",
): void {
  try {
    writeMessageSpan(context, message, answer);
  } catch {
    // A span must never change the server's answer.
  }
}

function writeMessageSpan(
  traced: TracedServer,
  message: InboundMessage,
  answer?: Answer | "closed",
): void {
  const { tracing, callerAttributes } = traced;
  const { outcome, errorType } = outcomeOf(message, answer);

  const target = targetOf(message, answer);
  // The client's requested tool name, passed only to per-tool redaction and
  // never recorded: `target` alone proves the server has the tool.
  const requestedToolName =
    typeof message.name === "string" ? message.name : undefined;
  const attributes: Attributes = {
    "mcp.method.name": message.method,
    ...callerAttributes,
    [VERCEL_RPC_ATTRIBUTES.outcome]: outcome,
  };
  if (message.method === "tools/call") {
    attributes["gen_ai.operation.name"] = "execute_tool";
  }
  if (target) {
    attributes[TARGET_ATTRIBUTES[message.method]] = target;
  }
  const requestId = message.id === undefined ? undefined : String(message.id);
  // IDs are unique per request anyway; the cap only keeps huge ones out.
  const isStorableId =
    requestId !== undefined && requestId.length <= MAX_REQUEST_ID_LENGTH;
  if (isStorableId) {
    attributes["jsonrpc.request.id"] = requestId;
  }
  const version = protocolVersionOf(message, answer);
  if (version) {
    attributes["mcp.protocol.version"] = version;
  }
  if (errorType) {
    attributes["error.type"] = errorType;
  }
  const errorCode =
    typeof answer === "object" ? answer.error?.code : undefined;
  if (typeof errorCode === "number") {
    attributes["rpc.response.status_code"] = String(errorCode);
  }

  // Only the server's own failures are span errors. A request the server
  // could not serve, invalid arguments and a client going away are the
  // caller's: Vercel still reports them as `request_error`.
  const isServerError = SERVER_FAILURES.has(outcome);

  let name = message.method;
  if (target) {
    name = `${message.method} ${target}`;
  }

  const span = tracing.tracer.startSpan(
    name,
    {
      kind: SPAN_KIND_SERVER,
      startTime: message.startTime,
      attributes,
      links: clientTraceLinks(message.clientTrace),
    },
    message.parentContext,
  );
  if (isServerError) {
    span.setStatus({ code: SPAN_STATUS_ERROR });
  }
  // Serializing a large message costs time, so only for a span that is kept.
  if (span.isRecording()) {
    const requestSize = jsonSize(message.received);
    if (requestSize !== undefined) {
      span.setAttribute(VERCEL_RPC_ATTRIBUTES.requestSize, requestSize);
    }
    const responseSize =
      typeof answer === "object" ? jsonSize(answer) : undefined;
    if (responseSize !== undefined) {
      span.setAttribute(VERCEL_RPC_ATTRIBUTES.responseSize, responseSize);
    }
    const payloadOptions = payloadOptionsOf(traced.capturePayloads);
    if (
      payloadOptions &&
      message.method === "tools/call" &&
      !message.ambiguous
    ) {
      const argument = toolArgumentsOf(message);
      if (argument.present) {
        const captured = payloadAttribute(
          argument.value,
          "argument",
          requestedToolName,
          payloadOptions,
        );
        if (captured !== undefined) {
          span.setAttribute(PAYLOAD_ATTRIBUTES.argument, captured);
        }
      }
      if (typeof answer === "object" && answer !== null) {
        const response = toolResponseOf(answer);
        if (response.present) {
          const captured = payloadAttribute(
            response.value,
            "response",
            requestedToolName,
            payloadOptions,
          );
          if (captured !== undefined) {
            span.setAttribute(PAYLOAD_ATTRIBUTES.response, captured);
          }
        }
      }
    }
  }
  span.end();
}

function readInboundMessage(
  received: JSONRPCMessage,
  tracing: McpTracing,
): InboundMessage | undefined {
  if (!("method" in received)) {
    return undefined;
  }
  const params = (received as { params?: Record<string, unknown> }).params;
  const meta = params?._meta as Record<string, unknown> | undefined;
  const message: InboundMessage = {
    method: knownMcpMethod(received.method),
    name: params?.name,
    ambiguous: false,
    protocolVersion: protocolVersion(meta?.[PROTOCOL_VERSION_META_KEY]),
    clientTrace: clientTraceFrom(meta),
    received,
    startTime: Date.now(),
    parentContext: tracing.activeContext(),
  };
  if ("id" in received) {
    message.id = received.id;
  }
  return message;
}

/** What a traced server's spans need. */
export interface TracedServer {
  tracing: McpTracing;
  /** What the handler knows about the caller: route, client and auth outcome. */
  callerAttributes: Attributes;
  /**
   * Opt-in capture of `tools/call` arguments and results as JSON strings.
   * Omitted or `false` records neither.
   */
  capturePayloads?: boolean | McpPayloadCaptureOptions;
}

/**
 * Records a span for every request and notification the transport hands to
 * `server`. The SDK connects each per-request server to its own transport, and
 * splits a batch into messages before this sees them.
 */
export function traceMcpMessages(
  server: McpServer,
  traced: TracedServer,
): ToolFailureReporter {
  const { tracing } = traced;
  // Messages waiting for an answer, oldest first for each ID. Answers take
  // them in order through a cursor rather than `shift()`, so a batch that
  // repeats one ID stays linear. Replaced when the server connects.
  let unanswered = new Map<
    RequestId,
    { messages: InboundMessage[]; next: number }
  >();
  const connect = server.connect.bind(server);
  server.connect = async (transport) => {
    await connect(transport);
    unanswered = new Map();
    const { onmessage, onclose } = transport;
    const send = transport.send.bind(transport);

    transport.onmessage = (received, extra) => {
      const message = trackInbound(received);
      const isNotification = message !== undefined && message.id === undefined;
      try {
        onmessage?.(received, extra);
      } finally {
        if (isNotification) {
          recordMessageSpan(traced, message);
        }
      }
    };

    /** Reads and queues an inbound message; never throws. */
    function trackInbound(received: JSONRPCMessage): InboundMessage | undefined {
      try {
        const message = readInboundMessage(received, tracing);
        if (message?.id !== undefined) {
          // Before dispatch: the server answers an unknown method synchronously.
          const pending = unanswered.get(message.id);
          if (pending) {
            // The first collision marks the message already waiting; later ones
            // only need to mark themselves.
            if (pending.messages.length === 1) {
              pending.messages[0].ambiguous = true;
            }
            message.ambiguous = true;
            pending.messages.push(message);
          } else {
            unanswered.set(message.id, { messages: [message], next: 0 });
          }
        }
        return message;
      } catch {
        return undefined;
      }
    }

    /** Takes the oldest message waiting for this answer; never throws. */
    function takeAnswered(sent: JSONRPCMessage): InboundMessage | undefined {
      try {
        const isAnswer =
          !("method" in sent) && "id" in sent && sent.id !== undefined;
        if (!isAnswer) {
          return undefined;
        }
        const id = sent.id as RequestId;
        const pending = unanswered.get(id);
        if (!pending) {
          return undefined;
        }
        const message = pending.messages[pending.next];
        pending.next += 1;
        if (pending.next >= pending.messages.length) {
          unanswered.delete(id);
        }
        return message;
      } catch {
        return undefined;
      }
    }

    transport.send = (sent, options) => {
      const message = takeAnswered(sent);
      if (message) {
        recordMessageSpan(traced, message, sent as Answer);
      }
      return send(sent, options);
    };

    transport.onclose = () => {
      for (const pending of unanswered.values()) {
        for (const message of pending.messages.slice(pending.next)) {
          recordMessageSpan(traced, message, "closed");
        }
      }
      unanswered.clear();
      onclose?.();
    };
  };

  return (requestId, failure) => {
    const pending = unanswered.get(requestId);
    // With two pending calls under one ID, the report can't be matched.
    const isSingleCall = pending !== undefined && pending.messages.length === 1;
    if (!isSingleCall) {
      return false;
    }
    pending.messages[0].reportedFailure = failure;
    return true;
  };
}
