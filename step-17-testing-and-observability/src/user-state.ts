import { DurableObject } from "cloudflare:workers";
import { MAX_LINES, MAX_QUANTITY } from "./create-order";
import type { EventName, EventOccurrence } from "./events";
import { matches } from "./events";
import { tenantObjectName, type TenantContext } from "./tenant";
import { newWebhookId, postSigned, resolverFor, type DeliveryOutcome } from "./webhooks";

/**
 * UserState: one Durable Object per signed-in user per company, holding that
 * person's draft order and their write rate limit.
 *
 * Why a Durable Object and not KV or Neon: all requests for one name reach one
 * object, which handles them in turn, so two calls can't both read the same
 * stale count. KV can't promise that, and short-lived drafts and counters don't
 * belong with the business records in Neon.
 *
 * This is application state behind the verified user, not an MCP session: /mcp
 * stays stateless (createMcpHandler), and the draft is still there after a
 * reconnect or from another app.
 *
 * Everything is in the object's own storage, never only in memory: an idle
 * object is removed from memory at any time and rebuilt on the next call.
 */

export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export type DraftLine = { product_id: number; quantity: number };

export type Draft = {
  /** Saved on the order at submit, so a retried submit can't create a second one. */
  draftId: string;
  customerId: number | null;
  items: DraftLine[];
  updatedAt: number;
  /** Set while submit_draft is saving the order; the draft can't change meanwhile. */
  submitting: boolean;
};

export type RateResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };
export type DraftChange = { ok: true; draft: Draft } | { ok: false; reason: string };

/** A webhook subscription (events/subscribe). Its id comes from (user, url, name, arguments), so the same subscribe call is a refresh. */
export type Subscription = {
  id: string;
  name: EventName;
  /** The checked subscription arguments (plain values, so they cross the RPC boundary). */
  arguments: Record<string, string | number | boolean | null>;
  url: string;
  /** The client's whsec_ secret. Never returned or logged. */
  secret: string;
  /** When the lease ends (ms since the epoch). The client renews it by subscribing again. */
  refreshBefore: number;
  createdAt: number;
};

/** Per subscription: the event IDs already delivered (the newest MAX_DELIVERED) and the webhook-id of each delivery still being tried. */
type Delivered = { ids: string[]; pending: Record<string, string> };

/** The last sales.threshold_reached sent to this user. */
type LastThreshold = { month: string; threshold: number };

export type DeliveryReport = { sent: number; skipped: number; failed: number; retry: boolean };

export const MAX_SUBSCRIPTIONS = 10;
export const MAX_DELIVERED = 500;

/** Already sent for this month at this target or a higher one: a copy, or a target lowered after it fired. */
function isAlreadySent(last: LastThreshold, event: EventOccurrence): boolean {
  return last.month === String(event.data.month) && last.threshold >= Number(event.data.threshold);
}

export const SUBMITTING_MESSAGE =
  "This draft is being submitted, so it can't be changed. Call submit_draft again to finish it (it never creates a second order), then start a new draft.";

export class UserState extends DurableObject<Env> {
  /**
   * Counts one write-tool call. A sliding window: at most WRITE_LIMIT calls in
   * any WINDOW_MS. A refused call is not counted, so waiting always helps.
   */
  async takeWrite(): Promise<RateResult> {
    const now = Date.now();
    const recent = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((at) => at > now - WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put("writes", recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  /** The draft, or null. A draft past its day is gone even if the alarm is late. */
  async getDraft(): Promise<Draft | null> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (!draft) return null;
    if (!draft.submitting && Date.now() - draft.updatedAt >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete("draft");
      return null;
    }
    return draft;
  }

  /** Sets the customer and adds quantities; a product already on the draft gets the sum. */
  async addToDraft(change: { customerId?: number; items: DraftLine[] }): Promise<DraftChange> {
    const draft: Draft = (await this.getDraft()) ?? { draftId: crypto.randomUUID(), customerId: null, items: [], updatedAt: 0, submitting: false };
    if (draft.submitting) return { ok: false, reason: SUBMITTING_MESSAGE };
    const quantities = new Map(draft.items.map((l) => [l.product_id, l.quantity]));
    for (const { product_id, quantity } of change.items) quantities.set(product_id, (quantities.get(product_id) ?? 0) + quantity);
    if (quantities.size > MAX_LINES) {
      return { ok: false, reason: `An order can have at most ${MAX_LINES} products. Nothing was added. Submit this draft and start another.` };
    }
    for (const [productId, quantity] of quantities) {
      if (quantity > MAX_QUANTITY) {
        return { ok: false, reason: `Product #${productId} would have ${quantity} units; the most per product is ${MAX_QUANTITY}. Nothing was added.` };
      }
    }
    const next: Draft = {
      ...draft,
      customerId: change.customerId ?? draft.customerId,
      items: [...quantities].map(([product_id, quantity]) => ({ product_id, quantity })),
      updatedAt: Date.now(),
    };
    await this.ctx.storage.put("draft", next);
    // One alarm per object: moving it forward on each change means "a day untouched".
    await this.reschedule();
    return { ok: true, draft: next };
  }

  async clearDraft(): Promise<DraftChange | { ok: true; draft: null }> {
    const draft = await this.getDraft();
    if (draft?.submitting) return { ok: false, reason: SUBMITTING_MESSAGE };
    await this.ctx.storage.delete("draft");
    await this.reschedule();
    return { ok: true, draft };
  }

  /** Freezes the draft while its order is saved. Calling it again returns the same draft. */
  async beginSubmit(): Promise<Draft | null> {
    const draft = await this.getDraft();
    if (!draft) return null;
    const frozen = { ...draft, submitting: true, updatedAt: Date.now() };
    await this.ctx.storage.put("draft", frozen);
    await this.reschedule();
    return frozen;
  }

  /** The order is saved: drop the draft (only the one that was submitted). */
  async finishSubmit(draftId: string): Promise<void> {
    if ((await this.ctx.storage.get<Draft>("draft"))?.draftId !== draftId) return;
    await this.ctx.storage.delete("draft");
    await this.reschedule();
  }

  /** The order was refused and nothing saved: let the user fix the draft. */
  async reopenDraft(draftId: string): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft?.draftId === draftId) await this.ctx.storage.put("draft", { ...draft, submitting: false });
  }

  /**
   * Wakes the object when the draft has sat untouched for a day or the first
   * webhook subscription's lease ends, even if nobody has called it since.
   * Runs at least once, so it only deletes what is really old.
   */
  override async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft && Date.now() - draft.updatedAt >= DRAFT_TTL_MS) await this.ctx.storage.delete("draft");
    await this.pruneSubscriptions();
    if (!(await this.ctx.storage.get("draft")) && Object.keys(await this.subscriptions()).length === 0) {
      // Nothing left worth keeping: an empty object costs no storage.
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.reschedule();
  }

  /** One alarm per object: the earliest of "the draft is a day old" and "a subscription's lease ends". */
  private async reschedule(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    const times = Object.values(await this.subscriptions()).map((s) => s.refreshBefore);
    if (draft) times.push(draft.updatedAt + DRAFT_TTL_MS);
    if (times.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...times));
  }

  // --- Step 15: this user's webhook subscriptions to events (EVENTS.md) -----

  private async subscriptions(): Promise<Record<string, Subscription>> {
    return (await this.ctx.storage.get<Record<string, Subscription>>("subscriptions")) ?? {};
  }

  private async pruneSubscriptions(): Promise<void> {
    const subs = await this.subscriptions();
    const now = Date.now();
    const expired = Object.keys(subs).filter((id) => subs[id]!.refreshBefore <= now);
    if (expired.length === 0) return;
    for (const id of expired) {
      delete subs[id];
      await this.ctx.storage.delete(`delivered:${id}`);
    }
    await this.ctx.storage.put("subscriptions", subs);
  }

  /** Creates or renews a subscription (events/subscribe is an idempotent upsert on its key). */
  async upsertSubscription(sub: Omit<Subscription, "createdAt">): Promise<{ ok: true; subscription: Subscription; created: boolean } | { ok: false; reason: "limit" }> {
    await this.pruneSubscriptions();
    const subs = await this.subscriptions();
    const existing = subs[sub.id];
    if (!existing && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) return { ok: false, reason: "limit" };
    // A refresh replaces the secret (rotation) and the lease; the key fields can't change (they make the id).
    const next: Subscription = { ...sub, createdAt: existing?.createdAt ?? Date.now() };
    subs[sub.id] = next;
    await this.ctx.storage.put("subscriptions", subs);
    await this.reschedule();
    return { ok: true, subscription: next, created: !existing };
  }

  async removeSubscription(id: string): Promise<boolean> {
    const subs = await this.subscriptions();
    if (!subs[id]) return false;
    delete subs[id];
    await this.ctx.storage.put("subscriptions", subs);
    await this.ctx.storage.delete(`delivered:${id}`);
    await this.reschedule();
    return true;
  }

  /** This user's live subscriptions, without their secrets (for tests and logs). */
  async listSubscriptions(): Promise<Array<Omit<Subscription, "secret">>> {
    await this.pruneSubscriptions();
    return Object.values(await this.subscriptions()).map(({ secret: _secret, ...rest }) => rest);
  }

  /**
   * Delivers new events to this user's webhook subscriptions. Called by the
   * events queue consumer only for users who are members of the company right
   * now (D1), so a removed member is never called.
   *
   * At least once, without copies: an event already delivered to a
   * subscription is skipped (the delivered list), and a retry reuses the same
   * webhook-id. A sales.threshold_reached the user was already sent for that
   * month and target is skipped too (the last threshold sent).
   *
   * Returns how many were sent and whether any failed in a way worth retrying,
   * so the consumer can retry the queue message.
   */
  async deliverEvents(events: EventOccurrence[]): Promise<DeliveryReport> {
    await this.pruneSubscriptions();
    const subs = Object.values(await this.subscriptions());
    const report: DeliveryReport = { sent: 0, skipped: 0, failed: 0, retry: false };
    if (subs.length === 0) return report;
    const resolve = resolverFor(this.env as { WEBHOOK_DNS?: string });
    const lastThreshold = await this.ctx.storage.get<LastThreshold>("lastThreshold");

    for (const event of events) {
      if (event.name === "sales.threshold_reached" && lastThreshold && isAlreadySent(lastThreshold, event)) {
        report.skipped++;
        continue;
      }
      let anySent = false;
      for (const sub of subs) {
        if (sub.name !== event.name || !matches(sub.name, sub.arguments, event.data)) continue;
        const deliveredKey = `delivered:${sub.id}`;
        const delivered = (await this.ctx.storage.get<Delivered>(deliveredKey)) ?? { ids: [], pending: {} };
        if (delivered.ids.includes(event.eventId)) {
          report.skipped++;
          continue;
        }
        // The same webhook-id for every attempt of this delivery, kept in storage before the first try.
        const webhookId = delivered.pending[event.eventId] ?? newWebhookId();
        delivered.pending[event.eventId] = webhookId;
        await this.ctx.storage.put(deliveredKey, delivered);

        const body = JSON.stringify({ ...event, cursor: null });
        const outcome: DeliveryOutcome = await postSigned({ url: sub.url, secret: sub.secret, webhookId, subscriptionId: sub.id, body }, resolve);

        // Read again: another call may have run while the POST was in flight.
        const after = (await this.ctx.storage.get<Delivered>(deliveredKey)) ?? { ids: [], pending: {} };
        if (outcome.ok || !outcome.retry) {
          // Delivered, or refused for good (410, 413, a URL that now fails the checks): either way, done.
          delete after.pending[event.eventId];
          if (!after.ids.includes(event.eventId)) after.ids = [...after.ids, event.eventId].slice(-MAX_DELIVERED);
          await this.ctx.storage.put(deliveredKey, after);
        }
        console.log(
          JSON.stringify({
            event: "event_delivery",
            subscription: sub.id,
            event_id: event.eventId,
            name: event.name,
            ok: outcome.ok,
            ...(outcome.ok ? { status: outcome.status } : { reason: outcome.reason, retry: outcome.retry }),
          }),
        );
        if (outcome.ok) {
          report.sent++;
          anySent = true;
        } else {
          report.failed++;
          if (outcome.retry) report.retry = true;
        }
      }
      if (event.name === "sales.threshold_reached" && anySent) {
        await this.ctx.storage.put("lastThreshold", { month: String(event.data.month), threshold: Number(event.data.threshold) } satisfies LastThreshold);
      }
    }
    return report;
  }
}

/**
 * The caller's own object. The name is built from the verified company and user
 * (org:<orgId>:user:<userId>), never from tool input: whoever chooses the name
 * chooses whose draft and limit they touch.
 */
export function userStateFor(namespace: DurableObjectNamespace, ctx: Pick<TenantContext, "orgId" | "userId">) {
  // cf types a binding to this Worker's own Durable Object (bound by Worker
  // name in cloudflare.config.ts) as an untyped namespace, so the class is
  // named here, once, for every caller.
  const typed = namespace as unknown as DurableObjectNamespace<UserState>;
  return typed.get(typed.idFromName(tenantObjectName(ctx, "user")));
}
