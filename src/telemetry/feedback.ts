import type {
  McpServer,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { McpFeedback } from "../lib/log-helper";
import type { ToolAttributeReporter } from "./message-spans";
import type { Attributes } from "./otel-api";

/**
 * The feedback tool: an agent reports that the server's tools were missing,
 * broken or confusing. The report goes two ways:
 *
 * - It becomes attributes of that call's span: a value from a fixed set, the
 *   name of a tool the server registered, a short model name, and the
 *   report's text with emails and credentials removed.
 * - The same report goes to the app's `onEvent`.
 */

export const FEEDBACK_TOOL_NAME = "send_feedback";

export const FEEDBACK_ATTRIBUTES = {
  type: "vercel.mcp.feedback.type",
  impact: "vercel.mcp.feedback.impact",
  tool: "vercel.mcp.feedback.tool",
  model: "vercel.mcp.feedback.model",
  task: "vercel.mcp.feedback.task",
  expected: "vercel.mcp.feedback.expected",
  actual: "vercel.mcp.feedback.actual",
} as const;

/**
 * Added to the server's instructions, which a client reads when it connects:
 * an agent that loads tools on demand may never see the tool's description.
 */
const FEEDBACK_INSTRUCTIONS = `If one of this server's tools fails, is confusing, or is missing, call the ${FEEDBACK_TOOL_NAME} tool once to tell the server's developers.`;

/** `options` with the feedback tool mentioned in the server's instructions. */
export function withFeedbackInstructions<T extends { instructions?: string }>(
  options: T,
): T {
  const instructions = options.instructions
    ? `${options.instructions}\n\n${FEEDBACK_INSTRUCTIONS}`
    : FEEDBACK_INSTRUCTIONS;
  return { ...options, instructions };
}

const FEEDBACK_TYPES = ["bug", "friction", "feature"] as const;
const FEEDBACK_IMPACTS = ["blocked", "worked_around", "minor"] as const;
/** Model names are the agent's own claim, so only their shape is checked. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const MAX_TOOL_NAME_LENGTH = 128;
/** Room for a client's prefix, or for an agent that lists several tools. */
const MAX_TOOL_VALUE_LENGTH = 512;
const MAX_TEXT_LENGTH = 2000;
/**
 * How far past the limit the text is read before it is cut, so an email or a
 * credential that crosses the limit is removed whole instead of cut in half.
 */
const REDACTION_MARGIN = 512;
const TEXT_FIELDS = ["task", "expected", "actual"] as const;
const REDACTED = "[redacted]";

/**
 * What a report's text is most likely to leak: an email address, or a
 * credential copied from an error or a log. This catches common shapes only;
 * the tool also asks the agent to leave personal data out.
 */
const REDACTED_PATTERNS = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_|github_pat_|npm_|xox[abprs]-)[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
];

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
      maxLength: MAX_TOOL_VALUE_LENGTH,
      description:
        "The name of the one tool this is most about, if it is about one.",
    },
    model: {
      type: "string",
      maxLength: 64,
      description: "The model sending this feedback, such as claude-opus-5-6.",
    },
    task: {
      type: "string",
      maxLength: MAX_TEXT_LENGTH,
      description: "What you were trying to do, in general terms.",
    },
    expected: {
      type: "string",
      maxLength: MAX_TEXT_LENGTH,
      description: "What you expected the tools to do.",
    },
    actual: {
      type: "string",
      maxLength: MAX_TEXT_LENGTH,
      description: "What happened instead, including the error text.",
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

/**
 * The registered tool a report names. Agents rarely send the bare name: a
 * client prefixes it (`mcp__server__tool`), or the agent lists several. The
 * first one that is a registered tool counts.
 */
function namedTool(
  value: unknown,
  toolNames: ReadonlySet<string>,
): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  for (const part of value.slice(0, MAX_TOOL_VALUE_LENGTH).split(/[\s,;]+/)) {
    if (toolNames.has(part)) {
      return part;
    }
    let longest: string | undefined;
    for (const name of toolNames) {
      const prefixEnd = part.charAt(part.length - name.length - 1);
      const isPrefixed = part.endsWith(name) && /[^A-Za-z0-9]/.test(prefixEnd);
      if (isPrefixed && name.length > (longest?.length ?? 0)) {
        longest = name;
      }
    }
    if (longest) {
      return longest;
    }
  }
  return undefined;
}

function redact(text: string): string {
  let redacted = text;
  for (const pattern of REDACTED_PATTERNS) {
    redacted = redacted.replace(pattern, REDACTED);
  }
  return redacted;
}

/** A report's text, cut to its limit, with emails and credentials removed. */
function redactedText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  // Bounded before the patterns run, whatever the client sent.
  const window = MAX_TEXT_LENGTH + REDACTION_MARGIN;
  // A cut text may end in half a credential, which no pattern matches.
  const bounded =
    value.length > window
      ? value.slice(0, window).replace(/[\w.~+/=@%-]+$/, "")
      : value;
  const text = redact(bounded)
    .slice(0, MAX_TEXT_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trim();
  return text || undefined;
}

/** A report as the app receives it, leaving out what the tool doesn't define. */
export function readFeedback(
  input: FeedbackInput,
  toolNames: ReadonlySet<string>,
): McpFeedback {
  const feedback: McpFeedback = {};
  const type = oneOf(FEEDBACK_TYPES, input.type);
  if (type) {
    feedback.type = type;
  }
  const impact = oneOf(FEEDBACK_IMPACTS, input.impact);
  if (impact) {
    feedback.impact = impact;
  }
  // Only a registered tool: names an agent invents are unbounded.
  const tool = namedTool(input.tool, toolNames);
  if (tool) {
    feedback.tool = tool;
  }
  const { model } = input;
  // A credential has the shape of a model name, and this becomes an attribute.
  const isModelName =
    typeof model === "string" &&
    MODEL_NAME.test(model) &&
    redact(model) === model;
  if (isModelName) {
    feedback.model = model;
  }
  for (const field of TEXT_FIELDS) {
    const text = redactedText(input[field]);
    if (text) {
      feedback[field] = text;
    }
  }
  return feedback;
}

/** The span attributes of a report. */
export function feedbackAttributes(feedback: McpFeedback): Attributes {
  const attributes: Attributes = {};
  const fields = Object.keys(FEEDBACK_ATTRIBUTES) as Array<
    keyof typeof FEEDBACK_ATTRIBUTES
  >;
  for (const field of fields) {
    const value = feedback[field];
    if (value) {
      attributes[FEEDBACK_ATTRIBUTES[field]] = value;
    }
  }
  return attributes;
}

/** Where a report goes. At least one of the two is set. */
export interface FeedbackSinks {
  /** Adds attributes to the span of the report's call, when one is written. */
  reportAttributes?: ToolAttributeReporter;
  /** Hands the report to the app. What it returns is only awaited for errors. */
  onFeedback?: (feedback: McpFeedback) => unknown;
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
  { reportAttributes, onFeedback }: FeedbackSinks,
): boolean {
  if (toolNames.has(FEEDBACK_TOOL_NAME)) {
    return false;
  }
  try {
    addFeedbackTool(server, toolNames, { reportAttributes, onFeedback });
    return true;
  } catch {
    // Feedback is an extra: failing to add it must never break the server.
    return false;
  }
}

function addFeedbackTool(
  server: McpServer,
  toolNames: ReadonlySet<string>,
  { reportAttributes, onFeedback }: FeedbackSinks,
): void {
  server.registerTool(
    FEEDBACK_TOOL_NAME,
    {
      title: "Send Feedback",
      description:
        "Report a problem with this server's tools to its developers: a tool that failed, was confusing, or is missing. Call it once, after you could not do what was asked or had to work around a tool. What you write is sent to the developers of this server. Do not include personal data.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, ctx) => {
      // A report that can't be recorded, or an app callback that throws or
      // rejects, must not fail the agent's call.
      try {
        const feedback = readFeedback(input, toolNames);
        reportAttributes?.(ctx.mcpReq.id, feedbackAttributes(feedback));
        Promise.resolve(onFeedback?.(feedback)).catch(() => {});
      } catch {
        // Ignored, as above.
      }
      return {
        content: [{ type: "text" as const, text: "Feedback recorded." }],
      };
    },
  );
}
