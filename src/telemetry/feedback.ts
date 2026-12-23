import type {
  McpServer,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { ToolAttributeReporter } from "./message-spans";
import type { Attributes } from "./otel-api";

/**
 * The feedback tool: an agent reports that the server's tools were missing,
 * broken or confusing, and the report becomes attributes of that call's span.
 * Every attribute is bounded: a value from a fixed set, the name of a tool the
 * server registered, or a short model name. Nothing else the agent sends is
 * recorded.
 */

export const FEEDBACK_TOOL_NAME = "send_feedback";

export const FEEDBACK_ATTRIBUTES = {
  type: "vercel.mcp.feedback.type",
  impact: "vercel.mcp.feedback.impact",
  tool: "vercel.mcp.feedback.tool",
  model: "vercel.mcp.feedback.model",
} as const;

const FEEDBACK_TYPES = ["bug", "friction", "feature"] as const;
const FEEDBACK_IMPACTS = ["blocked", "worked_around", "minor"] as const;
/** Model names are the agent's own claim, so only their shape is checked. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const MAX_TOOL_NAME_LENGTH = 128;

const INPUT_JSON_SCHEMA = {
  type: "object",
  properties: {
    type: {
      type: "string",
      enum: FEEDBACK_TYPES,
      description:
        "bug: a tool failed or answered wrongly. friction: a tool worked but was confusing or slow to use. feature: no tool does what was needed.",
    },
    impact: {
      type: "string",
      enum: FEEDBACK_IMPACTS,
      description:
        "blocked: the task could not be done. worked_around: it was done another way. minor: it cost little.",
    },
    tool: {
      type: "string",
      maxLength: MAX_TOOL_NAME_LENGTH,
      description: "The name of the tool this is about, if it is about one.",
    },
    model: {
      type: "string",
      maxLength: 64,
      description: "The model sending this feedback, such as claude-opus-5-6.",
    },
  },
} as const;

type FeedbackInput = Record<string, unknown>;

/**
 * Accepts any arguments: a report with a field the server can't use is still a
 * report, so validation never fails the agent's call.
 */
const inputSchema: StandardSchemaWithJSON<FeedbackInput> = {
  "~standard": {
    version: 1,
    vendor: "mcp-handler",
    validate: (value) => {
      const isObject =
        typeof value === "object" && value !== null && !Array.isArray(value);
      if (isObject) {
        return { value: value as FeedbackInput };
      }
      return { value: {} };
    },
    jsonSchema: {
      input: () => INPUT_JSON_SCHEMA,
      output: () => INPUT_JSON_SCHEMA,
    },
  },
};

function oneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): T | undefined {
  return values.find((allowed) => allowed === value);
}

/** The span attributes of a report, leaving out what isn't bounded. */
export function feedbackAttributes(
  input: FeedbackInput,
  toolNames: ReadonlySet<string>,
): Attributes {
  const attributes: Attributes = {};
  const type = oneOf(FEEDBACK_TYPES, input.type);
  if (type) {
    attributes[FEEDBACK_ATTRIBUTES.type] = type;
  }
  const impact = oneOf(FEEDBACK_IMPACTS, input.impact);
  if (impact) {
    attributes[FEEDBACK_ATTRIBUTES.impact] = impact;
  }
  // Only a registered tool: names an agent invents are unbounded.
  const { tool, model } = input;
  if (typeof tool === "string" && toolNames.has(tool)) {
    attributes[FEEDBACK_ATTRIBUTES.tool] = tool;
  }
  if (typeof model === "string" && MODEL_NAME.test(model)) {
    attributes[FEEDBACK_ATTRIBUTES.model] = model;
  }
  return attributes;
}

/**
 * Collects the names of the tools registered on `server` from now on, so a
 * report can only name one of them.
 */
export function trackToolNames(server: McpServer): Set<string> {
  const names = new Set<string>();
  const registerTool = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  (server as { registerTool: unknown }).registerTool = (
    ...args: unknown[]
  ) => {
    const registered = registerTool(...args);
    const [name] = args;
    if (typeof name === "string" && name.length <= MAX_TOOL_NAME_LENGTH) {
      names.add(name);
    }
    return registered;
  };
  return names;
}

/**
 * Registers the feedback tool on `server`, after the server's own tools.
 * Returns `false` when the server already has a tool with that name, which
 * stays as it is.
 */
export function registerFeedbackTool(
  server: McpServer,
  toolNames: ReadonlySet<string>,
  report: ToolAttributeReporter,
): boolean {
  if (toolNames.has(FEEDBACK_TOOL_NAME)) {
    return false;
  }
  try {
    addFeedbackTool(server, toolNames, report);
    return true;
  } catch {
    // Feedback is an extra: failing to add it must never break the server.
    return false;
  }
}

function addFeedbackTool(
  server: McpServer,
  toolNames: ReadonlySet<string>,
  report: ToolAttributeReporter,
): void {
  server.registerTool(
    FEEDBACK_TOOL_NAME,
    {
      title: "Send Feedback",
      description:
        "Report a problem with this server's tools to its developers: a tool that failed, was confusing, or is missing. Call it once, after you could not do what was asked or had to work around a tool. Do not include personal data.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, ctx) => {
      try {
        report(ctx.mcpReq.id, feedbackAttributes(input, toolNames));
      } catch {
        // A report that can't be recorded must not fail the agent's call.
      }
      return {
        content: [{ type: "text" as const, text: "Feedback recorded." }],
      };
    },
  );
}
