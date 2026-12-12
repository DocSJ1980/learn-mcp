/**
 * Step 15: webhook delivery for the Events extension (EVENTS.md, "Webhook safety").
 *
 * A webhook URL comes from a client, so the server must not let it point the
 * Worker at an address it shouldn't reach (server-side request forgery). The
 * checks here are our own, not left to the platform:
 * - https only, on the default port, with no user name or password in the URL;
 * - every address the host resolves to (or the IP literal itself) must be an
 *   ordinary public address: none of the IANA special-purpose ranges
 *   (loopback, private, link-local, carrier NAT, documentation, multicast...);
 * - checked when a client subscribes AND again before every delivery, because
 *   DNS can change in between;
 * - redirects are never followed (a 3xx is a failed delivery);
 * - a 5-second timeout.
 * Workers' fetch can't pin the checked IP, so a DNS answer that changes between
 * the check and the connection (rebinding) is still possible; Cloudflare's own
 * block on private addresses is the second line.
 *
 * Deliveries are signed the Standard Webhooks way, as the extension requires:
 *   webhook-signature: v1,<base64 HMAC-SHA256(secret, "<webhook-id>.<webhook-timestamp>.<body>")>
 */

export const DELIVERY_TIMEOUT_MS = 5_000;
export const MAX_BODY_BYTES = 256 * 1024;

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

// --- Addresses --------------------------------------------------------------

/** IPv4 ranges a webhook must never reach (IANA IPv4 Special-Purpose Address Registry, plus multicast and reserved). */
const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n;
}

export function isPublicIPv4(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return false;
  return !BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4ToInt(base)!;
    return n >= start && n < start + size;
  });
}

/** Expands an IPv6 address to 8 numbers, or null if it isn't one. Handles "::" and a trailing IPv4 part. */
function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  if (text.includes("%")) return null; // zone ids (fe80::1%eth0) are local by definition
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const n = v4ToInt(v4[1]!);
    if (n === null) return null;
    text = `${text.slice(0, -v4[1]!.length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

export function isPublicIPv6(ip: string): boolean {
  const g = v6Groups(ip);
  if (!g) return false;
  const embeddedV4 = () => `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 address inside.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicIPv4(embeddedV4());
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIPv4(embeddedV4());
  // Only global unicast (2000::/3) can be public at all.
  if ((g[0]! & 0xe000) !== 0x2000) return false; // ::, ::1, fc00::/7, fe80::/10, ff00::/8, 64:ff9b:1::/48, 100::/64...
  if (g[0] === 0x2001 && g[1]! < 0x0200) return false; // 2001::/23 IETF protocol assignments (Teredo, ORCHID...)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32 documentation
  if (g[0] === 0x2002) return false; // 6to4: can wrap any IPv4 address
  if (g[0] === 0x3fff && g[1]! < 0x1000) return false; // 3fff::/20 documentation
  return true;
}

export function isPublicAddress(ip: string): boolean {
  return ip.includes(":") ? isPublicIPv6(ip) : isPublicIPv4(ip);
}

// --- DNS ----------------------------------------------------------------------

/** Resolves a host name to every A and AAAA address. Swappable for tests. */
export type Resolver = (host: string) => Promise<string[]>;

/** DNS over HTTPS through Cloudflare's resolver (a Worker has no other DNS API). */
export const dohResolver: Resolver = async (host) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"] as const) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (!response.ok) throw new WebhookUrlError(`The webhook host could not be looked up (DNS answered ${response.status}).`);
    const body = (await response.json()) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
    for (const answer of body.Answer ?? []) {
      if ((type === "A" && answer.type === 1) || (type === "AAAA" && answer.type === 28)) addresses.push(answer.data);
    }
  }
  return addresses;
};

/**
 * The resolver tests use (vitest.config.ts sets WEBHOOK_DNS=test): fixed
 * answers, no network. Two public hosts and one that points at a private address.
 */
export const TEST_HOSTS: Record<string, string[]> = {
  "hooks.example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
  "receiver.example.org": ["93.184.215.15"],
  "rebind.example.com": ["93.184.215.16", "10.0.0.7"],
};
export const testResolver: Resolver = async (host) => TEST_HOSTS[host] ?? [];

export function resolverFor(env: { WEBHOOK_DNS?: string }): Resolver {
  return env.WEBHOOK_DNS === "test" ? testResolver : dohResolver;
}

// --- URLs ---------------------------------------------------------------------

/** Checks the URL's form only (no network): https, default port, no credentials, a real host. Returns it normalised. */
export function checkWebhookUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError("The webhook URL is not a valid URL.");
  }
  if (url.protocol !== "https:") throw new WebhookUrlError("The webhook URL must use https.");
  if (url.port !== "") throw new WebhookUrlError("The webhook URL must use the default https port (443).");
  if (url.username || url.password) throw new WebhookUrlError("The webhook URL must not contain a user name or password.");
  if (url.hash) throw new WebhookUrlError("The webhook URL must not have a #fragment.");
  if (raw.length > 2048) throw new WebhookUrlError("The webhook URL is too long (2,048 characters at most).");
  const host = url.hostname;
  if (!host.includes(".") && !host.includes(":")) throw new WebhookUrlError("The webhook host must be a public domain name.");
  if (/\.(localhost|local|internal|lan|home|corp|test|invalid|example)$/i.test(host) || /^localhost$/i.test(host)) {
    throw new WebhookUrlError("The webhook host is not a public name.");
  }
  return url;
}

/** The full check, run at subscribe time and before every delivery: the shape, then every resolved address. */
export async function checkWebhookUrl(raw: string, resolve: Resolver): Promise<URL> {
  const url = checkWebhookUrlShape(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = v4ToInt(host) !== null || host.includes(":");
  let addresses: string[];
  try {
    addresses = literal ? [host] : await resolve(host);
  } catch (error) {
    if (error instanceof WebhookUrlError) throw error;
    throw new WebhookUrlError("The webhook host could not be looked up. Try again later.");
  }
  if (addresses.length === 0) throw new WebhookUrlError("The webhook host has no address.");
  if (!addresses.every(isPublicAddress)) throw new WebhookUrlError("The webhook host resolves to a private or reserved address, which this server never calls.");
  return url;
}

// --- Secrets and signatures ---------------------------------------------------

/** The client's secret: "whsec_" and base64 of 24 to 64 random bytes. Returns the key bytes, or null. */
export function secretKeyBytes(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** The webhook-signature header value: "v1," and base64 HMAC-SHA256 of "<id>.<timestamp>.<body>". */
export async function signWebhook(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = secretKeyBytes(secret);
  if (!key) throw new Error("Invalid webhook secret.");
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${toBase64(signature)}`;
}

/** A new webhook-id: high-entropy, letters and digits only, not derived from the event ID (the spec). */
export function newWebhookId(prefix = "msg"): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** Compares two strings in constant time (for the verification challenge). */
export function sameString(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

// --- Sending ------------------------------------------------------------------

export type DeliveryOutcome =
  /** Any 2xx: the receiver has it. */
  | { ok: true; status: number }
  /** 410 or 413: never retried for this delivery (the spec). */
  | { ok: false; retry: false; reason: string }
  /** Anything else: try again later. */
  | { ok: false; retry: true; reason: string };

export type SignedPost = { url: string; secret: string; webhookId: string; subscriptionId: string; body: string };

/** One signed POST. Checks the URL again first, never follows a redirect and gives up after 5 seconds. */
export async function postSigned(post: SignedPost, resolve: Resolver, fetcher: typeof fetch = fetch): Promise<DeliveryOutcome> {
  try {
    await checkWebhookUrl(post.url, resolve);
  } catch (error) {
    return { ok: false, retry: false, reason: error instanceof WebhookUrlError ? error.message : "url_check_failed" };
  }
  if (new TextEncoder().encode(post.body).length > MAX_BODY_BYTES) return { ok: false, retry: false, reason: "body_too_large" };
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetcher(post.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": post.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(post.secret, post.webhookId, timestamp, post.body),
        "x-mcp-subscription-id": post.subscriptionId,
      },
      body: post.body,
    });
  } catch (error) {
    return { ok: false, retry: true, reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_failed" };
  }
  // Read and drop the body, so the connection is freed.
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status };
  if (response.status === 410 || response.status === 413) return { ok: false, retry: false, reason: `http_${response.status}` };
  if (response.status >= 300 && response.status < 400) return { ok: false, retry: true, reason: "redirect_not_followed" };
  return { ok: false, retry: true, reason: response.status >= 500 ? "http_5xx" : "http_4xx" };
}

/**
 * Proves the URL wants these events before anything is delivered to it (the
 * spec's anti-flooding rule): either the receiver's origin publishes
 * /.well-known/mcp-webhook-receiver.json listing a path prefix of the URL, or
 * it answers a signed {"type":"verification","challenge"} POST with the same
 * challenge.
 */
export async function verifyEndpoint(
  url: string,
  secret: string,
  subscriptionId: string,
  resolve: Resolver,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: true; how: "well-known" | "challenge" } | { ok: false; reason: string }> {
  const target = await checkWebhookUrl(url, resolve);
  try {
    const wellKnown = await fetcher(`${target.origin}/.well-known/mcp-webhook-receiver.json`, {
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (wellKnown.ok) {
      const body = (await wellKnown.json().catch(() => null)) as { receivers?: unknown } | null;
      const receivers = Array.isArray(body?.receivers) ? body!.receivers.filter((r): r is string => typeof r === "string") : [];
      if (receivers.some((prefix) => prefix.startsWith("/") && target.pathname.startsWith(prefix))) return { ok: true, how: "well-known" };
    } else {
      await wellKnown.body?.cancel().catch(() => undefined);
    }
  } catch {
    // No well-known file: fall through to the challenge.
  }

  const challenge = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const body = JSON.stringify({ type: "verification", challenge });
  const timestamp = Math.floor(Date.now() / 1000);
  const webhookId = newWebhookId("msg_verification");
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(secret, webhookId, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_refused" };
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "challenge_failed" };
  }
  const echoed = (await response.json().catch(() => null)) as { challenge?: unknown } | null;
  return typeof echoed?.challenge === "string" && sameString(echoed.challenge, challenge) ? { ok: true, how: "challenge" } : { ok: false, reason: "challenge_failed" };
}
