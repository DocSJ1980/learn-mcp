import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DELIVERY_MODES,
  EVENT_NAMES,
  EVENT_TYPES,
  EVENTS_EXTENSION,
  decodeCursor,
  encodeCursor,
  eventTypeDescriptors,
  eventsAfter,
  latestSeq,
  matches,
  toOccurrence,
  type EventName,
} from "./events";
import type { Db } from "./db";
import type { TenantContext } from "./tenant";
import type { TenantRouter } from "./tenant-router";
import { userStateFor, type UserState } from "./user-state";
import { checkWebhookUrl, secretKeyBytes, verifyEndpoint, WebhookUrlError, type Resolver } from "./webhooks";

/**
 * Step 15: the server side of the MCP Events extension (io.modelcontextprotocol/events,
 * Beta, protocol 2026-07-28), built like step 14's Tasks on the SDK's
 * extension points: registerCapabilities() to advertise it in server/discover
 * and setRequestHandler() for each method. EVENTS.md has the plan.
 *
 * - events/list: the two event types, their arguments and payload schemas.
 * - events/poll: stateless; reads the company's outbox after the caller's cursor.
 * - events/subscribe and events/unsubscribe: webhook subscriptions, kept in the
 *   caller's own UserState object (org:<orgId>:user:<userId>).
 * - events/stream (push) is not offered: it answers Unsupported.
 *
 * The company and user always come from the verified token. Nothing here takes
 * them as input, and every read runs in the caller's company transaction.
 */

/** The extension's error codes (provisional in SEP-3415). */
export const EVENT_ERRORS = {
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

/** How often a poller should come back when there was nothing new. */
export const NEXT_POLL_MS = 30_000;
export const MAX_POLL_EVENTS = 50;
/** Webhook leases: a day unless the client asks for less, a week at most, never unlimited. */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 1000;

const Name = z.enum(EVENT_NAMES);
const Args = z.record(z.string(), z.unknown()).optional();

const PollParams = z.looseObject({
  name: Name,
  arguments: Args,
  cursor: z.string().max(64).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
});

const SubscribeParams = z.looseObject({
  name: Name,
  arguments: Args,
  delivery: z.looseObject({ mode: z.literal("webhook"), url: z.string().max(2048), secret: z.string().max(200) }),
  cursor: z.string().max(64).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
});

const UnsubscribeParams = z.looseObject({
  name: Name,
  arguments: Args,
  delivery: z.looseObject({ url: z.string().max(2048) }),
});

const eventError = (code: number, message: string, data?: Record<string, unknown>) => new ProtocolError(code, message, data);

/** Checks a subscription's arguments against the event type's inputSchema. */
function parseArguments(name: EventName, raw: Record<string, unknown> | undefined): Record<string, number> {
  const parsed = EVENT_TYPES[name].args.safeParse(raw ?? {});
  if (!parsed.success) {
    throw eventError(ProtocolErrorCode.InvalidParams, `Invalid arguments for ${name}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  // Every argument either event type has is a number (min_total); drop the ones left out.
  return Object.fromEntries(Object.entries(parsed.data).filter((e): e is [string, number] => typeof e[1] === "number"));
}

/** Arguments as canonical JSON (keys sorted), so the same arguments always make the same subscription key. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * The subscription id: derived from (company, user, url, name, arguments), so the
 * same subscribe call is a refresh and another principal can never land on it.
 * A routing handle only, never accepted as input (the spec).
 */
export async function subscriptionId(ctx: Pick<TenantContext, "orgId" | "userId">, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const key = [ctx.orgId, ctx.userId, url, name, canonical(args)].join("\n");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return `sub_${[...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** How long a webhook lease lasts: the client's suggestion within our limits. */
export function grantTtl(requested: number | null | undefined): number {
  if (requested === undefined || requested === null) return DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, requested));
}

export type EventsDeps = {
  server: McpServer;
  tenant: TenantContext;
  router: TenantRouter;
  userState: DurableObjectNamespace<UserState>;
  resolve: Resolver;
  /** Injected for tests; the real fetch otherwise. */
  fetcher?: typeof fetch;
};

export function registerEvents({ server, tenant, router, userState, resolve, fetcher = fetch }: EventsDeps): void {
  server.server.registerCapabilities({
    extensions: { [EVENTS_EXTENSION]: {} },
    // ChatGPT's integration (its "MCP events" page, December 2026) follows the
    // earlier draft, which looked for a top-level "events" capability. Kept as
    // well, so both find it; the extension key above is the standard one.
    ...({ events: {} } as Record<string, unknown>),
  });
  const log = (event: string, fields: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event, org: tenant.orgId, user: tenant.userId, request: tenant.requestId, ...fields }));

  /** Reads in the caller's company transaction; a database failure is a retryable internal error. */
  async function read<T>(work: (db: Db) => Promise<T>): Promise<T> {
    try {
      return await router.forTenant(tenant, work, { readOnly: true });
    } catch (error) {
      log("events_read_failed", { kind: error instanceof Error ? error.name : typeof error });
      throw eventError(ProtocolErrorCode.InternalError, "The events could not be read (the database may be waking up). Try again in a few seconds.");
    }
  }

  server.server.setRequestHandler("events/list", { params: z.looseObject({ cursor: z.string().optional() }) }, async () => ({
    events: eventTypeDescriptors(),
  }));

  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    const args = parseArguments(params.name, params.arguments);
    const limit = Math.min(params.maxEvents ?? MAX_POLL_EVENTS, MAX_POLL_EVENTS);
    // null (or no) cursor: start from now. A cursor we can't read is refused, never guessed.
    if (params.cursor === null || params.cursor === undefined) {
      const seq = await read((db) => latestSeq(db, tenant.orgId));
      return { events: [], cursor: encodeCursor(seq), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
    }
    const after = decodeCursor(params.cursor);
    if (after === null) throw eventError(ProtocolErrorCode.InvalidParams, "Invalid cursor. Poll again with cursor null to start from now.");
    const notBefore = params.maxAgeMs !== undefined ? new Date(Date.now() - params.maxAgeMs) : undefined;
    // One more than asked, to know whether there is more.
    const rows = await read((db) => eventsAfter(db, tenant.orgId, { after, name: params.name, limit: limit + 1, notBefore }));
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    // The cursor moves past every row read, matching or not, so a filtered poll never reads them again.
    const cursor = encodeCursor(page.length ? page[page.length - 1]!.seq : after);
    const events = page.filter((r) => matches(params.name, args, r.data)).map(toOccurrence);
    log("events_poll", { name: params.name, returned: events.length, has_more: hasMore });
    return { events, cursor, truncated: false, hasMore, nextPollMs: NEXT_POLL_MS };
  });

  server.server.setRequestHandler("events/stream", { params: z.looseObject({ name: Name }) }, async () => {
    throw eventError(EVENT_ERRORS.Unsupported, "Push delivery is not offered by this server. Use poll or webhook.", {
      feature: "deliveryMode",
      value: "push",
      supported: [...DELIVERY_MODES],
    });
  });

  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params) => {
    const args = parseArguments(params.name, params.arguments);
    if (!secretKeyBytes(params.delivery.secret)) {
      throw eventError(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
    }
    let url: URL;
    try {
      url = await checkWebhookUrl(params.delivery.url, resolve);
    } catch (error) {
      if (error instanceof WebhookUrlError) throw eventError(ProtocolErrorCode.InvalidParams, error.message);
      throw error;
    }
    const id = await subscriptionId(tenant, url.href, params.name, args);
    const state = userStateFor(userState, tenant);

    // Prove the endpoint wants these events before anything is sent to it (the
    // spec's anti-flooding rule). Done on every first subscribe of a URL; a
    // refresh of a live subscription is already verified.
    const existing = (await state.listSubscriptions()).find((s) => s.id === id);
    if (!existing) {
      const verified = await verifyEndpoint(url.href, params.delivery.secret, id, resolve, fetcher).catch((error: unknown) => ({
        ok: false as const,
        reason: error instanceof WebhookUrlError ? error.message : "challenge_failed",
      }));
      if (!verified.ok) {
        log("events_subscribe_unverified", { name: params.name, subscription: id, reason: verified.reason });
        throw eventError(EVENT_ERRORS.CallbackEndpointError, "The webhook endpoint did not pass verification, so nothing will be sent to it.", {
          reason: verified.reason,
        });
      }
    }

    const refreshBefore = Date.now() + grantTtl(params.ttlMs);
    const saved = await state.upsertSubscription({ id, name: params.name, arguments: args, url: url.href, secret: params.delivery.secret, refreshBefore });
    if (!saved.ok) {
      throw eventError(EVENT_ERRORS.ResourceExhausted, "Too many event subscriptions for this user. Unsubscribe from one first.", { limit: "subscriptions", max: 10 });
    }
    const seq = await read((db) => latestSeq(db, tenant.orgId));
    log("events_subscribed", { name: params.name, subscription: id, created: saved.created });
    return {
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      // Webhooks deliver from now on: no replay of older events (they are in events/poll and list_recent_events).
      cursor: encodeCursor(seq),
      truncated: params.cursor !== undefined && params.cursor !== null,
    };
  });

  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params) => {
    const args = parseArguments(params.name, params.arguments);
    let href: string;
    try {
      href = new URL(params.delivery.url).href;
    } catch {
      throw eventError(ProtocolErrorCode.InvalidParams, "delivery.url is not a valid URL.");
    }
    const id = await subscriptionId(tenant, href, params.name, args);
    // Idempotent: unsubscribing from something that isn't there is still a success.
    const removed = await userStateFor(userState, tenant).removeSubscription(id);
    log("events_unsubscribed", { name: params.name, subscription: id, removed });
    return {};
  });
}
