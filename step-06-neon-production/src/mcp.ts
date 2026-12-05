import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { mcpResource } from "./auth";
import { buildServer } from "./server";
import { TenantSchema, type Tenant } from "./tenant";

// Created once when the Worker starts. The factory runs on every request and
// builds a new McpServer for the caller in `authInfo.extra.tenant`, which only
// the /mcp route below fills in, after it has checked the token and the
// membership. No request state lives in module scope; business data lives in Neon.
export const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    // Parse, don't trust: if a request ever reached here without a checked
    // tenant, this throws and the handler answers with an internal error.
    const tenant = TenantSchema.parse(authInfo?.extra?.tenant);
    // Hyperdrive hands out a connection string to its pool, which connects as
    // the connector role (stockroom_app), never the owner.
    return buildServer({ db: env.DB, databaseUrl: env.HYPERDRIVE.connectionString, tenant });
  },
  { route: "/mcp" },
);

/** Serves /mcp for an already-verified tenant. Tests call this directly. */
export function serveMcp(request: Request, tenant: Tenant, token = "verified", clientId = "verified-client") {
  return mcpHandler.fetch(request, {
    authInfo: { token, clientId, scopes: [], resource: new URL(mcpResource(env)), extra: { tenant } },
  });
}

