/**
 * Bounded values for MCP span attributes, so Vercel's RPC metrics can group by
 * them. Every value comes from a fixed vocabulary or a validated format. Tool
 * arguments, results, error messages, user IDs and raw user agents never
 * become attributes. The size of a message is a number, not its content.
 *
 * The keys follow the OpenTelemetry MCP semantic conventions, plus the
 * `vercel.rpc.*` keys Vercel observability shares across RPC-style protocols
 * for what the standard attributes have no key for.
 */

export const VERCEL_RPC_ATTRIBUTES = {
  outcome: "vercel.rpc.outcome",
  clientName: "vercel.rpc.client.name",
  route: "vercel.rpc.route",
  authOutcome: "vercel.rpc.auth.outcome",
  requestSize: "vercel.rpc.request.size",
  responseSize: "vercel.rpc.response.size",
} as const;

/**
 * Rules that name a specific client, checked against the user agent and
 * against the client ID metadata document's host and path. Ordered: the first
 * matching rule names the client.
 */
const SPECIFIC_CLIENT_RULES: Array<[RegExp, string]> = [
  [/claude-code/i, "claude-code"],
  [/codex/i, "codex"],
  [/Visual Studio Code|\bvscode\b|copilot/i, "vscode"],
  [/windsurf|codeium/i, "windsurf"],
  [/gemini/i, "gemini"],
  [/grok/i, "grok"],
  [/hermes-agent|nousresearch/i, "hermes"],
  [/opencode/i, "opencode"],
  [/perplexity/i, "perplexity"],
  [/mcp-inspector|modelcontextprotocol\/inspector/i, "mcp-inspector"],
];

/** Rules anchored to the start of a user agent; never run on a client ID. */
const USER_AGENT_RULES: Array<[RegExp, string]> = [
  [/^Claude-User\b/i, "claude"],
  [/^openai-mcp\b/i, "chatgpt"],
  [/^Cursor\b/i, "cursor"],
  [/^Muse\b/i, "muse"],
  [/^v0\b/i, "v0"],
  [/^Devin\b/i, "devin"],
  [/^omp\b/i, "omp"],
];

const CLIENT_HOST_RULES: Array<[RegExp, string]> = [
  [/(^|\.)claude\.ai$/, "claude"],
  [/(^|\.)(chatgpt|openai)\.com$/, "chatgpt"],
  [/(^|\.)v0\.(app|dev)$/, "v0"],
];

/**
 * An SDK or language runtime names what made the request, not the product
 * built on it, so these are checked last, after the client ID had its chance.
 */
const RUNTIME_RULES: Array<[RegExp, string]> = [
  [/^ai-sdk\b/i, "ai-sdk"],
  [/^(node|undici|node-fetch|axios)\b/i, "node"],
  [/^(python-httpx2?|python-requests|python-urllib|aiohttp)\b/i, "python"],
  [/^Go-http-client\b/i, "go"],
  [/^Bun\b/i, "bun"],
  [/^Deno\b/i, "deno"],
  [/^zig\b/i, "zig"],
  [/^curl\b/i, "curl"],
  [/^(okhttp|Java)\b/i, "java"],
];

function clientIdUrl(clientId: unknown): URL | undefined {
  const isMetadataDocument =
    typeof clientId === "string" && /^https:\/\//i.test(clientId);
  if (!isMetadataDocument) {
    return undefined;
  }
  try {
    return new URL(clientId);
  } catch {
    return undefined;
  }
}

function firstMatch(
  rules: Array<[RegExp, string]>,
  candidate: string | undefined,
): string | undefined {
  if (!candidate) {
    return undefined;
  }
  for (const [pattern, name] of rules) {
    if (pattern.test(candidate)) return name;
  }
  return undefined;
}

/**
 * Maps the user agent and OAuth client ID to a fixed client vocabulary.
 * Specific clients win over an SDK or runtime user agent. Unknown clients are
 * `other`; the raw user agent is never returned.
 */
export function mcpClientName(
  userAgent: string | null | undefined,
  clientId?: unknown,
): string {
  let agent: string | undefined;
  if (typeof userAgent === "string") {
    agent = userAgent.slice(0, 256);
  }
  const url = clientIdUrl(clientId);
  let metadataDocument: string | undefined;
  if (url) {
    // The path tells apart clients sharing a host (Codex on chatgpt.com).
    metadataDocument = `${url.hostname}${url.pathname}`;
  }

  return (
    firstMatch(SPECIFIC_CLIENT_RULES, agent) ??
    firstMatch(USER_AGENT_RULES, agent) ??
    firstMatch(SPECIFIC_CLIENT_RULES, metadataDocument) ??
    firstMatch(CLIENT_HOST_RULES, url?.hostname) ??
    firstMatch(RUNTIME_RULES, agent) ??
    "other"
  );
}

const MCP_METHODS = new Set([
  "initialize",
  "server/discover",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/roots/list_changed",
  "notifications/progress",
  "notifications/tasks/status",
  "tasks/get",
  "tasks/result",
  "tasks/list",
  "tasks/cancel",
  "subscriptions/listen",
  "events/list",
  "events/subscribe",
  "events/unsubscribe",
]);

/** Known MCP methods, `other` for anything else. */
export function knownMcpMethod(method: unknown): string {
  const isKnown = typeof method === "string" && MCP_METHODS.has(method);
  if (isKnown) {
    return method;
  }
  return "other";
}

/** A dated MCP protocol revision such as `2025-06-18`. */
export function protocolVersion(value: unknown): string | undefined {
  const isDatedRevision =
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (isDatedRevision) {
    return value;
  }
  return undefined;
}

export type RequestErrorType =
  | "invalid_request"
  | "not_found"
  | "forbidden"
  | "rate_limited";

export type MessageFailure =
  | { outcome: "request_error"; errorType: RequestErrorType | "cancelled" }
  | { outcome: "execution_failure"; errorType: "internal_error" };

/**
 * JSON-RPC error codes that mean the caller sent a request the server could
 * not serve: the ones the MCP semantic conventions list, and the ones
 * mcp-handler answers `events/*` requests with.
 */
const REQUEST_ERRORS = new Map<number, RequestErrorType>([
  [-32700, "invalid_request"], // Parse error
  [-32600, "invalid_request"], // Invalid request
  [-32601, "not_found"], // Method not found
  [-32602, "invalid_request"], // Invalid params, and unknown tools and prompts
  [-32002, "not_found"], // Resource not found
  [-32021, "invalid_request"], // Missing required client capability
  [-32022, "invalid_request"], // Unsupported protocol version
  [-32011, "not_found"], // Event or subscription not found
  [-32012, "forbidden"],
  [-32013, "rate_limited"], // Subscription limit
  [-32014, "invalid_request"], // Unsupported event option
  [-32015, "invalid_request"], // Callback verification failed
]);

/** Outcome and `error.type` of a message answered with a JSON-RPC error. */
export function rpcErrorOutcome(code: unknown): MessageFailure {
  let errorType: RequestErrorType | undefined;
  if (typeof code === "number") {
    errorType = REQUEST_ERRORS.get(code);
  }
  if (errorType) {
    return { outcome: "request_error", errorType };
  }
  return { outcome: "execution_failure", errorType: "internal_error" };
}
