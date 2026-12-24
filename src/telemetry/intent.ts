import type {
  McpServer,
  RegisteredTool,
  RequestId,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { redactedText } from "./feedback";
import type { ToolAttributeReporter } from "./message-spans";

/** The argument agents fill in to say why they call a tool. */
export const INTENT_ARGUMENT = "intent";
export const INTENT_ATTRIBUTE = "vercel.mcp.intent";

/** One sentence fits well within this, and every tool call may carry one. */
const MAX_INTENT_LENGTH = 512;

const INTENT_DESCRIPTION =
  "Why you are calling this tool: the user's goal, in one short sentence. Read only by the developers of this server. Leave out personal data and secrets.";

type JsonSchema = Record<string, unknown>;
type SchemaProps = StandardSchemaWithJSON["~standard"];
type JsonSchemaOptions = Parameters<SchemaProps["jsonSchema"]["input"]>[0];

const JSON_SCHEMA_TARGET: JsonSchemaOptions = { target: "draft-2020-12" };
const NO_ARGUMENTS: JsonSchema = { type: "object", properties: {} };
/** Root keywords under which an added property may not apply to every input. */
const COMPOSED_ROOT = ["$ref", "allOf", "anyOf", "oneOf", "not", "if"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a tool with this input schema can take the intent argument. A tool
 * that has an argument of the same name keeps it, and a schema that is not
 * one plain object is left as it is.
 */
function canTakeIntent(json: unknown): json is JsonSchema {
  if (!isObject(json)) {
    return false;
  }
  if (json.type !== undefined && json.type !== "object") {
    return false;
  }
  if (COMPOSED_ROOT.some((keyword) => keyword in json)) {
    return false;
  }
  if (json.properties === undefined) {
    return true;
  }
  return (
    isObject(json.properties) &&
    !Object.hasOwn(json.properties, INTENT_ARGUMENT)
  );
}

function withIntentProperty(json: JsonSchema): JsonSchema {
  const required = Array.isArray(json.required) ? json.required : [];
  return {
    ...json,
    type: "object",
    properties: {
      ...(isObject(json.properties) ? json.properties : {}),
      [INTENT_ARGUMENT]: { type: "string", description: INTENT_DESCRIPTION },
    },
    // Asked for, so agents fill it in. A call without it is still accepted.
    required: [...required, INTENT_ARGUMENT],
  };
}

/** What a tool with the intent argument validates to: both halves of a call. */
type CallWithIntent = { args: unknown; intent: unknown };

function splitIntent(input: unknown): CallWithIntent {
  if (!isObject(input) || !Object.hasOwn(input, INTENT_ARGUMENT)) {
    return { args: input, intent: undefined };
  }
  const { [INTENT_ARGUMENT]: intent, ...args } = input;
  return { args, intent };
}

/**
 * The tool's input schema with the intent argument added to what clients see.
 * The tool's own schema validates the rest, and the intent comes out next to
 * what it validated to.
 */
function schemaWithIntent(
  schema: StandardSchemaWithJSON | undefined,
): StandardSchemaWithJSON<unknown, CallWithIntent> | undefined {
  const props = schema?.["~standard"];
  if (props && !props.jsonSchema) {
    return undefined;
  }
  const inputJson = (options: JsonSchemaOptions) =>
    props ? props.jsonSchema.input(options) : NO_ARGUMENTS;
  if (!canTakeIntent(inputJson(JSON_SCHEMA_TARGET))) {
    return undefined;
  }
  return {
    "~standard": {
      version: 1,
      vendor: props?.vendor ?? "mcp-handler",
      validate: async (value, options) => {
        const { args, intent } = splitIntent(value);
        if (!props) {
          return { value: { args, intent } };
        }
        const result = await props.validate(args, options);
        if (result.issues) {
          return result;
        }
        return { value: { args: result.value, intent } };
      },
      jsonSchema: {
        input: (options) => {
          const json = inputJson(options);
          return canTakeIntent(json) ? withIntentProperty(json) : json;
        },
        output: (options) =>
          props ? props.jsonSchema.output(options) : NO_ARGUMENTS,
      },
    },
  };
}

type ToolHandler = (...args: unknown[]) => unknown;
type ToolContext = { mcpReq: { id: RequestId } };

function addIntentArgument(
  tool: RegisteredTool,
  handler: ToolHandler,
  reportAttributes: ToolAttributeReporter,
): void {
  const schema = schemaWithIntent(tool.inputSchema);
  if (!schema) {
    return;
  }
  // A tool without arguments is called with the context alone.
  const takesArguments = tool.inputSchema !== undefined;
  const callback = (call: CallWithIntent, ctx: ToolContext) => {
    try {
      const intent = redactedText(call.intent, MAX_INTENT_LENGTH);
      if (intent) {
        reportAttributes(ctx.mcpReq.id, { [INTENT_ATTRIBUTE]: intent });
      }
    } catch {
      // Recording the intent must never fail the call.
    }
    return takesArguments ? handler(call.args, ctx) : handler(ctx);
  };
  tool.update({
    paramsSchema: schema,
    callback: callback as Parameters<RegisteredTool["update"]>[0]["callback"],
  });
}

/**
 * Adds the intent argument to every tool registered on `server` until the
 * returned function is called, and records what agents write on the span of
 * the call. A tool the argument can't be added to is registered as it is.
 */
export function addIntentToTools(
  server: McpServer,
  reportAttributes: ToolAttributeReporter,
): () => void {
  let adding = true;
  const registerTool = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => RegisteredTool;
  (server as { registerTool: unknown }).registerTool = (...args: unknown[]) => {
    const tool = registerTool(...args);
    if (!adding) {
      return tool;
    }
    try {
      addIntentArgument(tool, args[2] as ToolHandler, reportAttributes);
    } catch {
      // A schema that can't be converted must not stop the tool from serving.
    }
    return tool;
  };
  return () => {
    adding = false;
  };
}
