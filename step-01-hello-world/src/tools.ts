import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a fresh MCP server with this step's tools.
 * Called once per request by the handler in index.ts, so nothing a request
 * does can leak into the next one.
 */
export function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for a person by name. Use this when the user asks you to greet or say hello to someone.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(100).describe("The name of the person to greet, e.g. \"Ayesha\"."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Pass an IANA time zone such as \"Asia/Karachi\" or \"Europe/London\" to get local time; leave it out for UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA time zone name, e.g. \"Asia/Karachi\". Defaults to UTC."),
      }),
      outputSchema: z.object({ timezone: z.string(), iso: z.string(), local: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A recoverable error the model can fix by retrying with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${tz}" is not a valid IANA time zone. Try a name like "Asia/Karachi" or "UTC".`,
            },
          ],
        };
      }
      const result = { timezone: tz, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `It is ${local} (${tz}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
