import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { buildServer } from "./notes";

// Created once when the Worker starts. The factory runs on every request and
// builds a new McpServer around the NOTES KV binding, so no request state lives
// in module scope and the notes themselves live only in KV.
//
// When a tool creates or deletes a note, it calls back into the handler's
// notify controls, which publish notifications/resources/list_changed. Only
// clients holding an open subscriptions/listen stream on this same Worker copy
// hear it. Others simply see the new list the next time they ask, which is
// fine here: nothing breaks if a notification is missed.
const mcpHandler = createMcpHandler(
  () => buildServer(env.NOTES, () => mcpHandler.notify.resourcesChanged()),
  { route: "/mcp" },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-03: the MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
