import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A DELIBERATELY BAD design of the notes tools, kept only for DESIGN.md's
 * comparison. It is never registered: index.ts serves the good version in notes.ts.
 *
 * What is wrong with it, on purpose:
 * - One vague tool, "notes", does four jobs, chosen by a free-text `action` string.
 * - No title, no description and no per-field descriptions, so the model has to guess.
 * - Loose schema: every field optional, no length limits, no enum, no id format.
 * - No annotations, so a host can't tell that it can delete data.
 * - No structured output: one blob of JSON text.
 * - Keeps the notes in a module-level Map, so they vanish when another copy of
 *   the Worker answers, and they are shared by every caller of this copy.
 * - Throws on failure, so the model gets an opaque error it can't act on.
 */

const memory = new Map<string, Record<string, unknown>>(); // ❌ state in the Worker's memory

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        data: z.any().optional(), // any: on purpose, this is the bad example
      }),
    },
    async ({ action, id, data }) => {
      if (action === "add") {
        const newId = String(memory.size + 1);
        memory.set(newId, data as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, newId }) }] };
      }
      if (action === "get") {
        if (!id || !memory.has(id)) throw new Error("ERR_404"); // ❌ opaque, unrecoverable
        return { content: [{ type: "text", text: JSON.stringify(memory.get(id)) }] };
      }
      if (action === "del") {
        memory.delete(id ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }
      return { content: [{ type: "text", text: JSON.stringify([...memory.entries()]) }] };
    },
  );
}
