# Observability

`createMcpHandler` writes one OpenTelemetry span per MCP request or
notification your server handles, following the
[OpenTelemetry MCP semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md).
On Vercel, those spans power the project's MCP observability: calls by tool,
method, client and outcome, failures by reason, and latency.

Spans are written only when your app registers an OpenTelemetry tracer
provider. `mcp-handler` itself has no runtime dependency on
`@opentelemetry/api`.

## Setup on Vercel

Install the OpenTelemetry packages:

```bash
npm install @vercel/otel @opentelemetry/api @opentelemetry/api-logs
```

Register OpenTelemetry in `instrumentation.ts` at the project root (or in
`src/` when your app uses it):

```ts
import { registerMcpOTel } from "mcp-handler/otel";

export function register() {
  registerMcpOTel();
}
```

`registerMcpOTel` takes the same configuration as `registerOTel` from
`@vercel/otel` 2.x. It names the service after the Vercel project, as Vercel's
default tracing does, and removes the raw `User-Agent` and `Referer`
attributes `@vercel/otel` adds to spans. The removal applies to every span in
the app, not only MCP spans.

`@vercel/otel` is ESM-only, so loading `mcp-handler/otel` with `require` needs
Node.js 20.19+ or 22.12+. Next.js bundles `instrumentation.ts`, so the setup
above is not affected.

### Upgrading from an app that already writes MCP spans

If your app already writes its own `SERVER` spans with `mcp.method.name`, set
`telemetry: false` or remove your spans when you upgrade. Otherwise every MCP
message gets two spans, and Vercel counts it twice. The same applies to
`mcp.event.*` spans that your MCP Events store or `verifyEndpoint` writes,
because `mcp-handler` now writes those spans around the same calls.

### Existing OpenTelemetry setups

If you already call `registerOTel` yourself, keep it: `mcp-handler` writes its
spans through any registered tracer provider. In that case `@vercel/otel`
still copies the raw `User-Agent` and `Referer` of the HTTP request onto the
spans it treats as roots; `registerMcpOTel` is what removes them.

Vercel collects traces only when the project has a sampling rule. The MCP
views count the spans Vercel stores, so trace 100% of your MCP route's
requests for exact counts. Spans from clients that send a not-sampled
`traceparent` are dropped.

## What each span records

Every MCP message gets one `SERVER` span named `{method}`, or
`{method} {target}` for `tools/call` and `prompts/get`:

| Attribute                 | Value                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `mcp.method.name`         | The MCP method, or `other` for unknown methods                                                   |
| `gen_ai.tool.name`        | The tool of a `tools/call`, when the server has it                                               |
| `gen_ai.prompt.name`      | The prompt of a `prompts/get`, when the server has it                                            |
| `gen_ai.operation.name`   | `execute_tool` on `tools/call`                                                                   |
| `jsonrpc.request.id`      | The request ID; absent on notifications                                                          |
| `mcp.protocol.version`    | The negotiated protocol revision, when known                                                     |
| `vercel.rpc.outcome`      | `success`, `input_required`, `request_error`, `execution_failure`, or what the tool reported (`api_error`, `tool_error`) |
| `vercel.rpc.client.name`  | A fixed client vocabulary from the user agent and OAuth client ID: a known client (`claude`, `cursor`, `codex`, `opencode`, …), else the SDK or runtime that made the request (`ai-sdk`, `node`, `python`, `go`, …), else `other` |
| `vercel.rpc.route`        | The `telemetry.route` option, `mcp` by default                                                   |
| `vercel.rpc.auth.outcome` | `authorized` with a token verified by `withMcpAuth`, otherwise `anonymous`                       |
| `error.type`              | On failure: `invalid_request`, `not_found`, `forbidden`, `rate_limited`, `cancelled` or `internal_error` |
| `rpc.response.status_code`| The JSON-RPC error code, when the answer is an error                                             |
| `vercel.rpc.request.size` | Bytes of the request or notification, serialized as compact UTF-8 JSON                           |
| `vercel.rpc.response.size`| Bytes of the response, serialized the same way; absent on notifications and when the connection closed first |

A JSON-RPC parse, request, method or params error (including an unknown tool
or prompt), a missing client capability, an unsupported protocol version,
tool arguments that fail the tool's input schema, and a request the client
cancelled are `request_error`s. A request still pending when the connection
closes is `cancelled` too, whether the client aborted the request or only
cancelled the response stream; `mcp-handler` never closes a connection with a
request still waiting.

A tool, prompt or resource that needs more input from the user
(`input_required` on 2026-07-28, or a URL elicitation) is `input_required`,
not a failure. The client's follow-up call with that input gets its own span. A tool call answered with `isError`, including
a tool that throws, and any other JSON-RPC error is an `execution_failure`.

Only the server's own failures (`execution_failure`, and a reported `api_error`
or `tool_error`) set the span status to `ERROR`. A request the
server could not serve, invalid tool arguments and a cancelled request are the
caller's, as the MCP semantic conventions describe for JSON-RPC errors.

Notification spans count notifications; they are not timed. The SDK runs
notification handlers after the span is written, so a slow or failing handler
doesn't show. Requests that reuse an ID within one batch, which the protocol
doesn't allow, are counted correctly, but their outcomes and durations may be
swapped.

When a request carries the client's trace in `params._meta` (the W3C
`traceparent` and `tracestate` keys SEP-414 defines), the message span and its
MCP Events spans link it, and keep the HTTP request as their parent. The MCP
semantic conventions suggest the client's trace as the parent instead, but
then a client could make your server record spans your own sampling would
drop. As a link, a span is recorded exactly when the request is sampled, so
Vercel's counts follow your sampling rule.

The two sizes are how large each JSON-RPC message is, so you can see which
tools send an agent the most data. A size is a number: the arguments and the
result themselves are never recorded. Both count the whole message, including
its JSON-RPC envelope and `_meta`, and not the HTTP body, which can carry
several messages or a stream. A message is measured as compact JSON, so a
pretty-printed request weighs less here than it did on the wire. Sizes are
measured only for spans that are recorded: an unsampled request costs nothing. Notifications the server sends while a request
runs, such as progress, are not part of the response size.

`mcp-handler` never records tool arguments, results, error messages, user IDs
or raw user agents. The one exception is a
[feedback report](#feedback-from-agents), when you turn that on: its bounded
fields and what the agent wrote, which can quote an error message. Tool and prompt names are recorded only when the server
answered with a result or a URL elicitation request, which only a registered
tool or prompt can send, so names a client invents never become attributes.

HTTP requests that never reach your server get no MCP span: a request
rejected by `withMcpAuth`, and one the MCP SDK rejects first (an invalid
envelope, an unsupported protocol revision, mismatched headers). Neither does
`subscriptions/listen`, which the MCP SDK serves as a long-lived stream
without handing it to your server.

## Reporting why a tool failed

By default, a tool call answered with an `isError` result is an
`execution_failure` with `error.type: internal_error`. When the tool knows
why it failed, it can say so with `experimental_setToolOutcome`, using the
handler's `ctx`, before it returns:

```ts
import { createMcpHandler, experimental_setToolOutcome } from "mcp-handler";

const handler = createMcpHandler((server) => {
  server.registerTool("list_projects", {}, async (ctx) => {
    const response = await fetch("https://api.example.com/projects");
    if (!response.ok) {
      experimental_setToolOutcome(ctx, {
        outcome: "api_error",
        errorType: response.status === 403 ? "forbidden" : "upstream_error",
      });
      return { isError: true, content: [{ type: "text", text: "Failed" }] };
    }
    return { content: [{ type: "text", text: await response.text() }] };
  });
});
```

| Outcome             | Use it when                                          | Default `error.type` |
| ------------------- | ---------------------------------------------------- | -------------------- |
| `api_error`         | An upstream API the tool called failed               | `api_error`          |
| `tool_error`        | The tool failed in a way it expects, such as a timeout | `tool_error`       |
| `execution_failure` | The tool broke                                       | `internal_error`     |
| `request_error`     | The caller asked for something the tool can't do     | `invalid_request`    |

`errorType` must be a short code (lowercase letters, digits and `_ . -`, up to
64 characters), such as `forbidden` or `timeout`; anything else falls back to
the default. The report applies only when the call's answer is an `isError`
result, so it can never mark a successful call as failed, and every outcome
except `request_error` sets the span status to `ERROR`. It does nothing when
telemetry is off or no tracer provider is registered.

## Feedback from agents

An agent that could not do what it was asked usually just stops, and you never
hear why. With `experimental_feedback`, your server gets one more tool,
`send_feedback`, that an agent calls to say a tool failed, was confusing, or is
missing:

```ts
createMcpHandler(initialize, {
  experimental_feedback: true,
});
```

The tool is off by default, and none of your own tools change. Each report is
an ordinary `tools/call` span for `send_feedback`, with what the agent said as
attributes:

| Attribute                    | Value                                                                  |
| ---------------------------- | ---------------------------------------------------------------------- |
| `vercel.mcp.feedback.type`   | `bug`, `friction` or `feature`                                         |
| `vercel.mcp.feedback.impact` | `blocked`, `worked_around` or `minor`                                  |
| `vercel.mcp.feedback.tool`   | The tool the report is about, when it is one your server registered    |
| `vercel.mcp.feedback.model`  | The model the agent says it is, when it is a short name without spaces |
| `vercel.mcp.feedback.task`   | What the agent was trying to do                                        |
| `vercel.mcp.feedback.expected` | What it expected your tools to do                                    |
| `vercel.mcp.feedback.actual` | What happened instead                                                  |

These are the only tool arguments `mcp-handler` records. The first four are
bounded: a value from a fixed set, the name of a registered tool, or a short
model name. Agents often name a tool the way their client does
(`mcp__server__tool`) or list several, so the first registered tool found in
the value counts. A name that only ends like one of your tools, such as
`web_search` for `search`, is not counted as that tool. Anything else an agent sends is left out, and the call still
succeeds, so a report never costs the agent a retry. The model is the agent's
own claim and is not verified.

The last three are the agent's own words. Each is cut to 2,000 characters, and
email addresses and common credentials (bearer and basic tokens, JWTs, API
keys with a known prefix, the password in a URL, and values after `password`,
`secret`, `token` or `api_key`) are replaced with `[redacted]` before the text
is recorded. Control characters are removed. That catches common shapes, not
everything: phone numbers, card numbers and keys with no known shape pass
through, so treat the text as something a user's data can be in. Anyone who
can call your server can send a report, so treat it as untrusted text too,
for example before handing it to a model. This is the one place `mcp-handler` records what an
agent wrote, and only for this tool.

With feedback on, `mcp-handler` also adds one sentence to your server's
`instructions`, after your own, telling agents the tool exists. Clients that
load tools on demand may otherwise never show an agent the tool. Don't
register a `send_feedback` tool of your own with the option on: yours is
kept, but the sentence is still added and would send agents to it.

To handle reports yourself, read the `FEEDBACK_RECEIVED` event in `onEvent`:

```ts
createMcpHandler(initialize, {
  experimental_feedback: true,
  onEvent: (event) => {
    if (event.type === "FEEDBACK_RECEIVED") {
      console.log(event.feedback);
      // { type: "bug", impact: "blocked", tool: "search_docs",
      //   task: "Find the refund policy", actual: "search_docs timed out" }
    }
  },
});
```

`event.feedback` has the same seven fields as the span, each only when the
agent sent it, with the same redaction. The `REQUEST_RECEIVED` event still
carries the request as the client sent
it, as it does for every tool. An `onEvent` that throws or rejects does not
fail the agent's call.

The tool is added only when a report has somewhere to go: spans are written,
or `onEvent` is set. If your server already registers a tool named
`send_feedback`, yours is kept and `mcp-handler` adds none. A report made in a
request your sampling rule drops gets no span, and still reaches `onEvent`.

Vercel counts `send_feedback` calls with your other tool calls. To leave them
out of a view, filter on `gen_ai.tool.name`.

A server that does not use `mcp-handler` can report the same way: register a
`send_feedback` tool and set these attributes on its `tools/call` span.

## MCP Events

With [MCP Events](MCP_EVENTS.md), `events/list`, `events/subscribe` and
`events/unsubscribe` are MCP messages like any other. Each subscription also
gets a span for every call `mcp-handler` makes to your adapters:

| Span                                   | Kind       | Attributes                                                                                                                  |
| -------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| `mcp.event.subscription prepare`       | `INTERNAL` | `vercel.mcp.subscription.action`, `vercel.mcp.subscription.outcome` (`prepared`), `vercel.mcp.event.type`                    |
| `mcp.event.verify_callback`            | `CLIENT`   | `vercel.mcp.event.outcome` (`verified` or `failed`), `vercel.mcp.event.type`, and the failure reason (`timeout`, `http_4xx`, …) as `error.type` |
| `mcp.event.subscription subscribe`     | `INTERNAL` | `vercel.mcp.subscription.outcome` (`subscribed`), `vercel.mcp.event.type`                                                   |
| `mcp.event.subscription unsubscribe`   | `INTERNAL` | `vercel.mcp.subscription.outcome` (`removed` or `not_found`)                                                                 |

Every event span also carries `vercel.rpc.client.name` and `vercel.rpc.route`.
A step that throws gets a short `error.type` (`rate_limited`, `forbidden`,
`not_found`, `cancelled` or `internal_error`); only `internal_error` sets the
span status to `ERROR`. Callback URLs, subscription IDs,
secrets, arguments and error messages are never recorded, and the event name
is recorded only once it matched your catalog.

Event delivery happens in your own worker, so `mcp-handler` writes no delivery
spans.

## Options

```ts
createMcpHandler(initialize, {
  telemetry: { route: "admin" },
});
```

- `telemetry.route`: a bounded label for this endpoint, to tell apart several
  MCP endpoints in one project. Don't derive it from the URL path.
- `telemetry: false`: write no spans.
- `experimental_feedback: true`: add the `send_feedback` tool, described in
  [Feedback from agents](#feedback-from-agents).
