import { DurableObject } from "cloudflare:workers";
import { MAX_LINES, MAX_QUANTITY } from "./create-order";
import { tenantObjectName, type TenantContext } from "./tenant";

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
    await this.ctx.storage.setAlarm(next.updatedAt + DRAFT_TTL_MS);
    return { ok: true, draft: next };
  }

  async clearDraft(): Promise<DraftChange | { ok: true; draft: null }> {
    const draft = await this.getDraft();
    if (draft?.submitting) return { ok: false, reason: SUBMITTING_MESSAGE };
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return { ok: true, draft };
  }

  /** Freezes the draft while its order is saved. Calling it again returns the same draft. */
  async beginSubmit(): Promise<Draft | null> {
    const draft = await this.getDraft();
    if (!draft) return null;
    const frozen = { ...draft, submitting: true, updatedAt: Date.now() };
    await this.ctx.storage.put("draft", frozen);
    await this.ctx.storage.setAlarm(frozen.updatedAt + DRAFT_TTL_MS);
    return frozen;
  }

  /** The order is saved: drop the draft (only the one that was submitted). */
  async finishSubmit(draftId: string): Promise<void> {
    if ((await this.ctx.storage.get<Draft>("draft"))?.draftId !== draftId) return;
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
  }

  /** The order was refused and nothing saved: let the user fix the draft. */
  async reopenDraft(draftId: string): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft?.draftId === draftId) await this.ctx.storage.put("draft", { ...draft, submitting: false });
  }

  /**
   * Wakes the object a day after the draft was last touched, even if nobody has
   * called it since. Runs at least once, so it only deletes what is really old.
   */
  override async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft && Date.now() - draft.updatedAt < DRAFT_TTL_MS) {
      await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
      return;
    }
    // Nothing left worth keeping: an empty object costs no storage.
    await this.ctx.storage.deleteAll();
  }
}

/**
 * The caller's own object. The name is built from the verified company and user
 * (org:<orgId>:user:<userId>), never from tool input: whoever chooses the name
 * chooses whose draft and limit they touch.
 */
export function userStateFor(namespace: DurableObjectNamespace<UserState>, ctx: Pick<TenantContext, "orgId" | "userId">) {
  return namespace.get(namespace.idFromName(tenantObjectName(ctx, "user")));
}
