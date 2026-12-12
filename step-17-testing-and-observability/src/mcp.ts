import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { getAuth, mcpResource } from "./auth";
import { embedderFor } from "./embeddings";
import { isDemoMode, loadSampleData } from "./provision";
import type { ImportMessage } from "./imports";
import type { EventsMessage } from "./events";
import { buildServer } from "./server";
import { resolverFor } from "./webhooks";
import { TenantContextSchema, type TenantContext } from "./tenant";
import { createTenantRouter, isTenantRouter, type TenantRouter } from "./tenant-router";
import { STOCKROOM_SCOPES } from "./scopes";

// Created once when the Worker starts. The factory runs on every request and
// builds a new McpServer for the caller in `authInfo.extra.tenant`: the
// TenantContext that only the /mcp route in index.ts fills in, after it has
// checked the token and the membership. Every tool, resource and prompt
// handler is registered inside that server, so each one gets this one context. No request state lives in module scope; business data lives in Neon.
export const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    // Parse, don't trust: if a request ever reached here without a checked
    // tenant, this throws and the handler answers with an internal error.
    const tenant = TenantContextSchema.parse(authInfo?.extra?.tenant);
    // The tenant router picks the company's database (shared or its own) and
    // connects through Hyperdrive as the connector role, never the owner.
    // index.ts passes the router it already used for the tier, so the catalog
    // is read once per request.
    const extraRouter = authInfo?.extra?.router;
    const router = isTenantRouter(extraRouter) ? extraRouter : createTenantRouter(env);
    return buildServer({
      db: env.DB,
      router,
      tenant,
      kv: env.SETTINGS_CACHE,
      // Built per request and only when a member tool needs it (see getAuth).
      authContext: () => getAuth(env).$context,
      appUrl: env.BETTER_AUTH_URL,
      // bge-m3 through the AI binding, or the test embedder when EMBEDDINGS is "test".
      embedder: embedderFor(env),
      // The binding only; the object is picked inside, from the tenant above.
      userState: env.USER_STATE,
      // The order-imports queue, for bulk_import_orders (step 12).
      importQueue: env.ORDER_IMPORTS as Queue<ImportMessage>,
      // The year-end report Workflow (step 13).
      reports: env.SALES_REPORTS,
      eventsQueue: env.EVENTS as Queue<EventsMessage>,
      webhookResolver: resolverFor(env as { WEBHOOK_DNS?: string }),
      // Seals destructive-tool confirmations (step 16, src/confirmations.ts).
      confirmKey: env.CONFIRM_SECRET,
      // Every tool call, per user (step 16).
      callLimit: env.CALL_LIMIT,
      sampleData: isDemoMode(env) ? () => loadSampleData(env, tenant, router) : null,
    });
  },
  { route: "/mcp" },
);

/** Serves /mcp for an already-verified tenant. Tests call this directly. */
export function serveMcp(
  request: Request,
  tenant: TenantContext,
  token = "verified",
  clientId = "verified-client",
  router?: TenantRouter,
  scopes: string[] = [...STOCKROOM_SCOPES],
) {
  return mcpHandler.fetch(request, {
    authInfo: {
      token,
      clientId,
      scopes,
      resource: new URL(mcpResource(env)),
      // Named in a 403 insufficient_scope challenge, so the client can find the authorization server.
      resourceMetadataUrl: `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource/mcp`,
      extra: { tenant, router },
    },
  });
}

