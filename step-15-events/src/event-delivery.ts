import { EVENTS_DLQ, EVENTS_QUEUE, EventsMessage, eventsMessageFor, hasStaleUnpublished, markPublished, toOccurrence, unpublishedEvents } from "./events";
import type { TenantContext } from "./tenant";
import { createTenantRouter, type TenantRouter } from "./tenant-router";
import { userStateFor, type DeliveryReport } from "./user-state";

/**
 * Step 15: publishing events from the outbox (EVENTS.md, "Delivering").
 *
 * The events queue carries only the tenant envelope of the request that wrote
 * the events. The consumer reads the company's unpublished events from the
 * outbox, inside that company's own transaction, and hands them to the
 * UserState object of every CURRENT member, which delivers them to that
 * member's webhook subscriptions. Delivery is at least once; the objects skip
 * what they already delivered.
 *
 * The consumer and the sweeper act for no person: they run under the server's
 * own service identity, with the least they need (read the outbox, mark it
 * published), and their logs say actor "service".
 */

const SERVICE_USER = "service-events";

const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, actor: "service", ...fields }));
const errorFields = (error: unknown) => ({ kind: error instanceof Error ? error.name : typeof error });

/** A context for the company as the service itself. The tier comes from the catalog. */
async function serviceContext(router: TenantRouter, orgId: string, requestId: string): Promise<TenantContext> {
  const { tier } = await router.placement(orgId);
  return { orgId, userId: SERVICE_USER, role: "member", tier, requestId };
}

/**
 * The company's members right now, from D1. This is the delivery-time
 * permission check: someone removed since they subscribed is not in it, so
 * their object is never asked to deliver.
 */
export async function currentMembers(db: D1Database, orgId: string): Promise<string[]> {
  const { results } = await db.prepare(`SELECT "userId" FROM "member" WHERE "organizationId" = ? ORDER BY "userId"`).bind(orgId).all<{ userId: string }>();
  return results.map((r) => r.userId);
}

type Outcome = "published" | "nothing" | "retry";

/** Publishes one company's unpublished events. Throws nothing: an unexpected error becomes "retry". */
export async function publishCompanyEvents(env: Env, orgId: string, requestId: string, router: TenantRouter = createTenantRouter(env), { giveUp = false } = {}): Promise<Outcome> {
  try {
    const ctx = await serviceContext(router, orgId, requestId);
    const rows = await router.forTenant(ctx, (db) => unpublishedEvents(db, orgId), { readOnly: true });
    if (rows.length === 0) return "nothing";
    const events = rows.map(toOccurrence);

    const total: DeliveryReport = { sent: 0, skipped: 0, failed: 0, retry: false };
    if (!giveUp) {
      for (const userId of await currentMembers(env.DB, orgId)) {
        try {
          const report = await userStateFor(env.USER_STATE, { orgId, userId }).deliverEvents(events);
          total.sent += report.sent;
          total.skipped += report.skipped;
          total.failed += report.failed;
          total.retry ||= report.retry;
        } catch (error) {
          log("event_member_delivery_failed", { org: orgId, request: requestId, ...errorFields(error) });
          total.retry = true;
        }
      }
      // A webhook that failed in a way worth retrying: leave the events
      // unpublished and let the queue try again. Subscriptions that got them
      // already skip them next time.
      if (total.retry) {
        log("events_publish_retry", { org: orgId, request: requestId, events: events.length, ...total });
        return "retry";
      }
    }
    await router.forTenant(ctx, (db) => markPublished(db, orgId, events.map((e) => e.eventId)), { readOnly: false });
    log(giveUp ? "events_publish_gave_up" : "events_published", { org: orgId, request: requestId, events: events.length, ...total });
    return "published";
  } catch (error) {
    log("events_publish_failed", { org: orgId, request: requestId, ...errorFields(error) });
    return "retry";
  }
}

/** Seconds before a failed message is tried again: longer each time. */
export const retryDelay = (attempts: number) => Math.min(30 * attempts, 300);

/** The queue() handler for the events queue and its dead-letter queue. */
export async function consumeEvents(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const dead = batch.queue === EVENTS_DLQ;
  const router = createTenantRouter(env);
  // Several messages for one company in a batch need one publish only.
  const done = new Map<string, Outcome>();
  for (const message of batch.messages) {
    const parsed = EventsMessage.safeParse(message.body);
    if (!parsed.success) {
      log("events_message_invalid", {});
      message.ack();
      continue;
    }
    const { orgId, requestId } = parsed.data.tenant;
    let outcome = done.get(orgId);
    if (!outcome) {
      // After every retry, the dead-letter consumer marks the events published
      // anyway (logged as given up), so one broken webhook can't hold the
      // company's events back for ever. They stay readable by poll and list_recent_events.
      outcome = await publishCompanyEvents(env, orgId, requestId, router, { giveUp: dead });
      done.set(orgId, outcome);
    }
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}

export const isEventsQueue = (queue: string) => queue === EVENTS_QUEUE || queue === EVENTS_DLQ;

/** How old an unpublished event must be before the sweeper re-queues it (the normal path takes seconds). */
export const SWEEP_AFTER_MS = 2 * 60 * 1000;

/**
 * The cron sweeper: finds companies whose events were committed but never
 * queued (the send after the commit failed) and queues them. Goes through every
 * company in D1, each in its own transaction; fine for a demo's few hundred
 * companies, and the place to add an index of pending companies when it isn't.
 */
export async function sweepOutbox(env: Env, router: TenantRouter = createTenantRouter(env)): Promise<number> {
  const requestId = `sweep-${crypto.randomUUID()}`;
  const { results } = await env.DB.prepare(`SELECT "id" FROM "organization"`).all<{ id: string }>();
  let queued = 0;
  for (const { id: orgId } of results) {
    try {
      const ctx = await serviceContext(router, orgId, requestId);
      const stale = await router.forTenant(ctx, (db) => hasStaleUnpublished(db, orgId, SWEEP_AFTER_MS), { readOnly: true });
      if (!stale) continue;
      await env.EVENTS.send(eventsMessageFor({ orgId, userId: SERVICE_USER, requestId }));
      queued++;
    } catch (error) {
      log("events_sweep_failed", { org: orgId, request: requestId, ...errorFields(error) });
    }
  }
  log("events_swept", { request: requestId, companies: results.length, queued });
  return queued;
}
