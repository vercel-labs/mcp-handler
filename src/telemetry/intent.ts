import type {
  McpServer,
  RegisteredTool,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

/** The argument agents fill in to say why they call a tool. */
export const INTENT_ARGUMENT = "intent";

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

function withoutIntent(args: unknown): unknown {
  if (!isObject(args) || !Object.hasOwn(args, INTENT_ARGUMENT)) {
    return args;
  }
  const { [INTENT_ARGUMENT]: _intent, ...rest } = args;
  return rest;
}

/**
 * The tool's input schema with the intent argument added to what clients see
 * and removed from what the tool validates and receives.
 */
function schemaWithIntent(
  schema: StandardSchemaWithJSON | undefined,
): StandardSchemaWithJSON | undefined {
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
      validate: (value, options) => {
        const args = withoutIntent(value);
        return props ? props.validate(args, options) : { value: args };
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

function addIntentArgument(tool: RegisteredTool, handler: unknown): void {
  const schema = schemaWithIntent(tool.inputSchema);
  if (!schema) {
    return;
  }
  if (tool.inputSchema) {
    tool.update({ paramsSchema: schema });
    return;
  }
  // A tool without arguments is called with the context alone. It has a
  // schema from here on, so the SDK would pass it the arguments first.
  const withoutArguments = handler as ToolHandler;
  tool.update({
    paramsSchema: schema,
    callback: ((_args: unknown, ctx: unknown) =>
      withoutArguments(ctx)) as Parameters<
      RegisteredTool["update"]
    >[0]["callback"],
  });
}

/**
 * Adds the intent argument to every tool registered on `server` from now on.
 * A tool the argument can't be added to is registered as it is.
 */
export function addIntentToTools(server: McpServer): void {
  const registerTool = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => RegisteredTool;
  (server as { registerTool: unknown }).registerTool = (...args: unknown[]) => {
    const tool = registerTool(...args);
    try {
      addIntentArgument(tool, args[2]);
    } catch {
      // A schema that can't be converted must not stop the tool from serving.
    }
    return tool;
  };
}
