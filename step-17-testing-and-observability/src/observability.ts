import { tracing } from "cloudflare:workers";

/**
 * Step 17: structured logs and custom spans (OBSERVABILITY.md).
 *
 * - One JSON log line per tool call (logToolCall), which Workers Logs indexes
 *   field by field, so "every failed create_order for company X today" is a
 *   query, not a grep.
 * - Custom spans (withSpan) around the slow, failure-prone hops: the database
 *   transaction, queue sends, queue consumers and Workflow starts. Cloudflare
 *   already traces each fetch and binding call; these name the step it
 *   belongs to and tag it with the request id.
 *
 * What may go in a log line or a span attribute: ids (company, user, request,
 * trace, import, report), tool names, counts, durations, outcomes and error
 * TYPES. Never a tool's arguments, an email, a name, a token, a connection
 * string, a query or a row (book lesson 18.16). The allowlists below are the
 * only way fields get in, so a new field has to be added here on purpose.
 */

type Scalar = string | number | boolean | undefined;

/** The fields a tool-call line may carry, and nothing else. */
export type ToolCallLog = {
  tool: string;
  org: string;
  user: string;
  request: string;
  durationMs: number;
  /** ok, error, refused, forbidden, rate_limited, confirm_asked or failed (it threw). */
  outcome: string;
  /** For a failure: the error's class name or code, never its message (messages can quote data). */
  errorType: string | null;
};

/** The trace this request belongs to, so a log line can be matched to its trace. */
export function currentTraceId(): string | undefined {
  try {
    const id = tracing.getActiveSpan()?.spanContext().traceId;
    // An all-zero id means tracing is off (local dev, tests).
    return id && !/^0+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the one structured line for a tool call. */
export function logToolCall(entry: ToolCallLog): void {
  const line = {
    event: "tool_call",
    tool: entry.tool,
    org: entry.org,
    user: entry.user,
    request: entry.request,
    trace: currentTraceId() ?? null,
    duration_ms: Math.max(0, Math.round(entry.durationMs)),
    outcome: entry.outcome,
    error_type: entry.errorType,
  };
  // Errors go to console.error, so the Workers Logs level filter finds them.
  if (entry.outcome === "ok" || entry.outcome === "confirm_asked") console.log(JSON.stringify(line));
  else console.error(JSON.stringify(line));
}

/** The class name or code of a thrown value: safe to log, unlike its message. */
export function errorTypeOf(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The code at the start of a tool's error answer ("NO_DATA: …", "RATE_LIMITED: …"),
 * or null. Only the code is kept: the rest of the text may hold user data.
 */
export function errorCodeOf(result: unknown): string | null {
  const { isError, content } = (result ?? {}) as { isError?: boolean; content?: unknown };
  if (!isError || !Array.isArray(content)) return null;
  const first = content[0] as { type?: string; text?: unknown } | undefined;
  const match = typeof first?.text === "string" ? /^([A-Z][A-Z0-9_]{1,39}):/.exec(first.text) : null;
  return match ? match[1]! : null;
}

/**
 * Runs `work` inside a custom span named `name`, tagged with `attributes` (ids
 * and counts only). The span ends when the work settles; a thrown error is
 * recorded by type and marks the span as failed, then is thrown on unchanged.
 * Where tracing is off (tests, local dev) the work simply runs.
 */
export function withSpan<T>(name: string, attributes: Record<string, Scalar>, work: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const result = await work();
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      span.setAttribute("error.type", errorTypeOf(error));
      span.setStatus({ code: "error" });
      throw error;
    }
  });
}
