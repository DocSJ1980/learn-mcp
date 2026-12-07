import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Fetches a Client ID Metadata Document (CIMD) for Better Auth's cimd() plugin.
 *
 * With CIMD, an AI app's client_id is an HTTPS URL that describes the app
 * (its name and redirect URIs). Our auth server fetches that URL, which means
 * anyone can make our server request a URL they choose. That is the classic
 * server-side request forgery (SSRF) risk, so this fetcher is strict.
 *
 * Better Auth ships a Node-only fetcher that resolves DNS once and pins the
 * address. Workers have no DNS API, so we can't pin. What protects us instead:
 * - Only https URLs on port 443, with a real host name (no IP literals, no
 *   localhost or internal-looking names).
 * - Redirects are never followed (a public URL can't bounce us somewhere else).
 * - A short timeout, so a slow host can't hold a request open.
 * - A Worker's fetch() goes out to the public internet from Cloudflare's
 *   network. It can't reach a private network behind it, which is what a
 *   DNS-rebinding attack against a self-hosted server would aim for.
 * The plugin itself caps the document size, checks the response, and rate
 * limits fetches per origin.
 */

const TIMEOUT_MS = 5_000;

// Redirect statuses we refuse outright. 304 Not Modified is NOT one of them:
// Better Auth's CIMD plugin revalidates a cached document with If-None-Match,
// and a 304 tells it the copy it already has is still good.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".arpa"];

function isIpLiteral(hostname: string): boolean {
  // IPv6 hosts arrive in brackets; IPv4 (and its odd forms like 0x7f.1) are all
  // digits, dots and hex markers. A real CIMD host always has a domain name.
  return hostname.startsWith("[") || /^[0-9.]+$/.test(hostname) || /^0x[0-9a-f.]+$/i.test(hostname);
}

export function assertSafeMetadataUrl(raw: string): URL {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:") throw new Error("Client metadata must be fetched over https");
  if (url.port !== "" && url.port !== "443") throw new Error("Client metadata must use the default https port");
  if (url.username || url.password) throw new Error("Client metadata URLs may not carry credentials");
  if (isIpLiteral(host)) throw new Error("Client metadata URLs must use a domain name, not an IP address");
  if (host === "localhost" || !host.includes(".") || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error("Client metadata URLs must be on a public domain");
  }
  return url;
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const raw = input instanceof Request ? input.url : input.toString();
  const url = assertSafeMetadataUrl(raw);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  // redirect: "manual" stops the runtime from following a 3xx on its own, and
  // we then refuse it here, so a public URL can't bounce us somewhere else.
  const response = await fetch(url, { ...init, method: "GET", redirect: "manual", signal });
  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(`Client metadata at ${url.href} answered with a redirect (${response.status}); redirects are not followed`);
  }
  return response;
};
