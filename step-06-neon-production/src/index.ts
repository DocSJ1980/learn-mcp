import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, mcpResource } from "./auth";
import { mcpHandler, serveMcp } from "./mcp";
import { servePage } from "./pages";
import { resolveTenant } from "./tenant";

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

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const auth = getAuth(env);

    if (url.pathname === "/mcp") {
      // Browsers send a CORS preflight without a token; let the MCP handler answer it.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      // requireMcpAuth checks the token's signature, issuer, expiry and audience
      // (it must be for this server's /mcp), and answers a missing or bad token
      // with 401 and the discovery link in WWW-Authenticate.
      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          const result = await resolveTenant(env.DB, claims);
          if (!result.ok) return noLongerMember(result.reason);
          const clientId = typeof claims.azp === "string" ? claims.azp : "unknown";
          return serveMcp(req, result.tenant, "bearer", clientId);
        },
        { resource: mcpResource(env) },
      );
      return withPublicCors(await protectedMcp(request));
    }

    if (url.pathname.startsWith("/.well-known/")) {
      // OAuth discovery: authorization server, OpenID and protected resource
      // metadata are all served by Better Auth's plugins.
      return withPublicCors(await auth.handler(request));
    }

    if (url.pathname.startsWith("/api/auth/")) {
      const response = await auth.handler(request);
      // Record which way each client registered, for NOTES.md (CIMD clients are
      // logged in auth.ts). No secrets: only the path and status.
      if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
        console.log(JSON.stringify({ event: "oauth_client_registered", method: "dcr", status: response.status }));
      }
      return response;
    }

    const page = servePage(url.pathname);
    if (page) return page;

    if (url.pathname === "/") {
      return new Response("learn-mcp-step-06: the MCP endpoint is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
