import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { getAuth } from "../src/auth";
import { serveMcp } from "../src/mcp";
import type { TenantContext } from "../src/tenant";

/**
 * Shared test helpers. Tool tests call the MCP handler directly with a tenant,
 * exactly as index.ts does after it has checked the token and the membership.
 * test/auth.test.ts covers that check itself, end to end.
 */

export const TENANT_A: TenantContext = { userId: "user_a_admin", orgId: "org_a", role: "admin", tier: "shared", requestId: "req_test" };

// Every 2026-07-28 request carries its own protocol version and client details
// (there is no initialize handshake any more).
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

let nextId = 1;

export function mcpRequest(method: string, params: Record<string, unknown>, name?: string, bearer?: string, metaOverride?: Record<string, unknown>): Request {
  const headers: Record<string, string> = {
    host: "localhost", // the handler rejects requests without Host (DNS-rebinding protection)
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: { ...META, ...metaOverride } } }),
  });
}

/** Sends one JSON-RPC request as `tenant` and returns the whole response body. */
export async function sendAs(tenant: TenantContext, method: string, params: Record<string, unknown>, name?: string, metaOverride?: Record<string, unknown>) {
  // No status check: a JSON-RPC error (such as resource not found) may come
  // back with an HTTP error status, and the tests look at the body instead.
  const response = await serveMcp(mcpRequest(method, params, name, undefined, metaOverride), tenant);
  return (await response.json()) as { result?: Record<string, any>; error?: { code: number; message: string } };
}

/** One tools/call, exactly as sent: a destructive tool answers with its confirmation question. */
export async function callToolOnceAs(tenant: TenantContext, name: string, args: Record<string, unknown>, metaOverride?: Record<string, unknown>) {
  const body = await sendAs(tenant, "tools/call", { name, arguments: args }, name, metaOverride);
  return body.result as Record<string, any>;
}

/**
 * Calls a tool as `tenant`. When a destructive tool asks for confirmation
 * (step 16), answers it the way a user would in a client without forms: sends
 * the token back with the word. The confirmation itself is tested in
 * test/confirmations.test.ts; the other tests are about what the tool does.
 */
export async function callToolAs(tenant: TenantContext, name: string, args: Record<string, unknown>) {
  const first = await callToolOnceAs(tenant, name, args);
  const asked = confirmationOf(first);
  if (!asked) return first;
  return callToolOnceAs(tenant, name, { ...args, confirmation_token: asked.confirmation_token, confirm: asked.word });
}

/** The two-call confirmation a destructive tool answered with, if any. */
export function confirmationOf(result: Record<string, any> | undefined): { word: string; confirmation_token: string } | undefined {
  return result?._meta?.["stockroom/confirmation"];
}

export const text = (result: Record<string, any>): string =>
  result.content.map((c: { text: string }) => c.text).join("\n");

/** Calls the Worker the way a browser on our own pages would. */
export function authFetch(path: string, body?: unknown, cookie?: string, ip = "203.0.113.10"): Promise<Response> {
  // cf-connecting-ip is what Cloudflare sets in production; the rate limiter counts by it.
  const headers: Record<string, string> = { origin: "http://localhost", "cf-connecting-ip": ip };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  return exports.default!.fetch(
    new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    }),
  );
}

/** Joins the name=value parts of every Set-Cookie header into one Cookie header. */
export function cookiesFrom(response: Response, previous = ""): string {
  const jar = new Map(previous ? previous.split("; ").map((c) => c.split("=", 2) as [string, string]) : []);
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const index = pair!.indexOf("=");
    jar.set(pair!.slice(0, index), pair!.slice(index + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

let userCounter = 0;
const TEST_PASSWORD = "correct-horse-battery-staple";

/** Creates a real user through the sign-up endpoint (which also creates their personal company). */
export async function signUp(label: string, displayName = label): Promise<{ userId: string; personalOrgId: string; cookie: string; email: string }> {
  const n = ++userCounter;
  const email = `${label.toLowerCase()}-${n}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  // A different test IP per sign-up, so these tests don't trip the sign-up rate limit
  // (rate-limit.test.ts checks that the limit itself works).
  const ip = `198.51.100.${n % 250}`;
  const response = await authFetch("/api/auth/sign-up/email", { email, password: TEST_PASSWORD, name: displayName }, undefined, ip);
  expect(response.status).toBe(200);
  const data = (await response.json()) as { user: { id: string } };
  const row = await env.DB.prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(data.user.id)
    .first<{ organizationId: string }>();
  return { userId: data.user.id, personalOrgId: row!.organizationId, cookie: cookiesFrom(response), email };
}

/** Adds an existing user to a company with a role, as an admin would. */
export async function addMember(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await getAuth(env).api.addMember({ body: { organizationId: orgId, userId, role } });
}

export async function removeMember(orgId: string, userId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).run();
}
