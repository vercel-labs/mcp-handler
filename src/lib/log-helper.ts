export type McpEventType =
  | "REQUEST_RECEIVED" // When a request is received from the client
  | "REQUEST_COMPLETED" // When a request completes
  | "FEEDBACK_RECEIVED" // When an agent calls the feedback tool
  | "ERROR"; // When an error occurs during any operation

export interface McpEventBase {
  type: McpEventType;
  timestamp: number;
}

export interface McpRequestEvent extends McpEventBase {
  type: "REQUEST_RECEIVED" | "REQUEST_COMPLETED";
  method: string;
  parameters?: unknown;
  result?: unknown;
  duration?: number; // For REQUEST_COMPLETED events
  status: "success" | "error";
}

export interface McpErrorEvent extends McpEventBase {
  type: "ERROR";
  error: Error | string;
  context?: string;
  source: "request" | "system";
  severity: "warning" | "error" | "fatal";
}

/**
 * What an agent reported through the `send_feedback` tool. Every field is
 * optional: an agent sends what it has.
 */
export interface McpFeedback {
  type?: "bug" | "friction" | "feature";
  impact?: "blocked" | "worked_around" | "minor";
  /** The tool the report is about, when the server registered it. */
  tool?: string;
  /** The model the agent says it is. Not verified. */
  model?: string;
  /** What the agent was trying to do. */
  task?: string;
  /** What the agent expected to happen. */
  expected?: string;
  /** What happened instead. */
  actual?: string;
}

export interface McpFeedbackEvent extends McpEventBase {
  type: "FEEDBACK_RECEIVED";
  feedback: McpFeedback;
}

export type McpEvent = McpRequestEvent | McpErrorEvent | McpFeedbackEvent;

export function createEvent<T extends McpEvent>(
  event: Omit<T, "timestamp">,
): T {
  return {
    ...event,
    timestamp: Date.now(),
  } as T;
}
