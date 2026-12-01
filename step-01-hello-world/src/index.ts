import { createMcpHandler } from "agents/mcp/server";
import { buildServer } from "./tools";

// Created once when the Worker starts. The factory runs on every request and
// builds a new McpServer, so no request state lives in module scope.
const mcpHandler = createMcpHandler(() => buildServer(), { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-01: the MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
