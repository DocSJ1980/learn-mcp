import { env } from "cloudflare:workers";
import { withSpan } from "./observability";
import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, mcpResource } from "./auth";
import { mcpHandler, serveMcp } from "./mcp";
import { servePage } from "./pages";
import { isDemoMode } from "./provision";
import { DatabaseUnavailableError } from "./db";
import { resolveTenant } from "./tenant";
import { createTenantRouter } from "./tenant-router";
import { SCOPES, STOCKROOM_SCOPES, scopesFromClaim } from "./scopes";

// The Durable Object class must be exported by the Worker's main module.
export { UserState } from "./user-state";
// The Workflow class must be exported by the main module too (step 13).
export { SalesReportWorkflow } from "./report-workflow";
import { consumeImports } from "./import-consumer";
import { consumeEvents, isEventsQueue, sweepOutbox } from "./event-delivery";

// Discovery documents are public, so browser-based clients (such as the MCP
// Inspector) may read them from any origin. Responses on /mcp also expose
// WWW-Authenticate, which tells a client where to sign in after a 401.
function withPublicCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-expose-headers", "WWW-Authenticate");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function noLongerMember(reason: string): Response {
  // 401 with invalid_token: the client drops the token and runs sign-in again,
  // where the person can pick a company they still belong to.
  const metadata = `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource/mcp`;
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: reason } },
    {
      status: 401,
      headers: {
        "www-authenticate": `Bearer error="invalid_token", error_description="${reason.replaceAll('"', "'")}", resource_metadata="${metadata}"`,
      },
    },
  );
}

function tenantLookupFailed(error: unknown, requestId: string): Response {
  // The tier comes from the shared database. If it can't be read, refuse the
  // call rather than guess a tier (a guess could send a company to the wrong
  // database). Logged without the message, which can quote values.
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : null;
  console.error(JSON.stringify({ event: "tenant_lookup_failed", request: requestId, kind: error instanceof Error ? error.name : typeof error, code }));
  const waking = error instanceof DatabaseUnavailableError;
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32603,
        message: waking
          ? "The company database did not respond (it may be waking up). Try again in a few seconds."
          : "The server could not work out where your company's data lives. Try again later.",
      },
    },
    { status: 503, headers: { "retry-after": "5" } },
  );
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    // Better Auth is built only on the routes that use it, and each of those
    // awaits it within the request. Building it on a route that never awaits
    // it (a page, "/", a CORS preflight) starts its process-wide set-up inside
    // a request that then ends; the Workers runtime won't let a later request
    // wait on that request's promise, so the next sign-in or /mcp call hangs.
    // (Found in step 07: GET /accept-invitation, then any /mcp call, hung.)
    const auth = () => getAuth(env);

    if (url.pathname === "/mcp") {
      // Browsers send a CORS preflight without a token; let the MCP handler answer it.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      // requireMcpAuth checks the token's signature, issuer, expiry and audience
      // (it must be for this server's /mcp), and answers a missing or bad token
      // with 401 and the discovery link in WWW-Authenticate.
      const protectedMcp = requireMcpAuth(
        auth(),
        async (req, claims) => {
          // One tenant context per request: company and user from the verified
          // token, membership and current role from D1, and a fresh request id
          // that logs and background work carry.
          // The router is made per request; its catalog lookup is shared by
          // the tier check here and every tool call in this request.
          const router = createTenantRouter(env);
          const requestId = crypto.randomUUID();
          let result;
          try {
            result = await resolveTenant(env.DB, claims, requestId, async (orgId) => (await router.placement(orgId)).tier);
          } catch (error) {
            return tenantLookupFailed(error, requestId);
          }
          if (!result.ok) return noLongerMember(result.reason);
          const clientId = typeof claims.azp === "string" ? claims.azp : "unknown";
          // The token's scopes go to the MCP SDK, which checks each tool's own
          // scope (src/scopes.ts) before the tool runs. The token itself is
          // never passed on: tools get the tenant context, not the bearer string.
          return serveMcp(req, result.tenant, "bearer", clientId, router, scopesFromClaim(claims.scope));
        },
        {
          resource: mcpResource(env),
          // Every call needs at least stockroom:read; a token without it gets
          // 403 insufficient_scope. A 401 challenge asks for all three, so a
          // client signs in once with the scopes it may need (SECURITY.md, R5).
          requiredScopes: [SCOPES.read],
          challengeScopes: STOCKROOM_SCOPES,
        },
      );
      return withPublicCors(await protectedMcp(request));
    }

    if (url.pathname.startsWith("/.well-known/")) {
      // OAuth discovery: authorization server, OpenID and protected resource
      // metadata are all served by Better Auth's plugins.
      return withPublicCors(await auth().handler(request));
    }

    if (url.pathname.startsWith("/api/auth/")) {
      const response = await auth().handler(request);
      // Record which way each client registered, for NOTES.md (CIMD clients are
      // logged in auth.ts). No secrets: only the path and status.
      if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
        console.log(JSON.stringify({ event: "oauth_client_registered", method: "dcr", status: response.status }));
      }
      return response;
    }

    const page = servePage(url.pathname, { demo: isDemoMode(env) });
    if (page) return page;

    if (url.pathname === "/") {
      return new Response("learn-mcp-step-17: the MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

  // The consumer of every queue, outside any /mcp request: the order imports
  // (step 12) and the events (step 15), each with its dead-letter queue.
  async queue(batch, env, _ctx): Promise<void> {
    // Step 17: a queue batch is its own trace. Tag it with the requests (and
    // their traces) that sent the messages, so it can be matched to them.
    const origins = batch.messages.map((m) => (m.body as { tenant?: { requestId?: string; traceId?: string } } | null)?.tenant);
    await withSpan(
      `queue.consume ${batch.queue}`,
      {
        "messaging.destination": batch.queue,
        "messaging.message_count": batch.messages.length,
        "stockroom.origin_requests": [...new Set(origins.map((o) => o?.requestId).filter(Boolean))].slice(0, 10).join(","),
        "stockroom.origin_traces": [...new Set(origins.map((o) => o?.traceId).filter(Boolean))].slice(0, 10).join(","),
      },
      () => (isEventsQueue(batch.queue) ? consumeEvents(batch, env) : consumeImports(batch, env)),
    );
  },

  // Step 15: the outbox sweeper, every 10 minutes (cloudflare.config.ts triggers).
  async scheduled(_controller, env, _ctx): Promise<void> {
    await sweepOutbox(env);
  },
} satisfies ExportedHandler<Env>;
