import { acceptedContent, CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec, inputRequired, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

/**
 * Step 16 (SECURITY.md R2 and R7): a destructive or irreversible tool runs only
 * after the user has typed a confirmation word.
 *
 * Two ways to ask, one seal:
 *
 * 1. Elicitation (clients that declare `elicitation` in their capabilities).
 *    The first call answers `input_required` with a form-mode elicitation that
 *    says exactly what will happen and asks the user to type the word. The
 *    client retries the SAME call with the answer (`inputResponses`) and the
 *    sealed `requestState` we gave it.
 * 2. Two calls (every other client: Claude and ChatGPT today). The first call
 *    changes nothing and answers with the same summary and a sealed
 *    `confirmation_token`. The second call sends the token back with the word
 *    the user typed (`confirm`).
 *
 * Both seals come from the SDK's createRequestStateCodec: HMAC-SHA256 with a
 * key kept as the Worker secret CONFIRM_SECRET, an expiry, and a constant-time
 * check. The codec binds only what our `bind` returns, and here it returns
 * (see bindingFor):
 *
 *   stockroom.confirm.v1 \0 <tool name> \0 <company id> \0 <user id> \0 <sha-256 of the arguments>
 *
 * all from the verified token (company, user) or the call itself (tool,
 * arguments), never from anything the client sends back. So a seal is refused
 * when it is missing, changed (bad MAC), expired (5 minutes), or presented for
 * another tool, other arguments, another user or another company (bind
 * mismatch). The codec SIGNS but does not encrypt: the client can read the
 * payload, so it holds only the tool name, never anything secret.
 *
 * Why the check runs here and not in the SDK's `requestState.verify` hook:
 * that hook runs before the handler and sees only the request context, not the
 * tool's arguments, so it could not bind them. Verifying inside the tool lets
 * the binding cover the arguments, and lets a refusal be a clear tool error
 * instead of a bare -32602.
 *
 * The forms ask only for a confirmation word: never for a password, a token or
 * payment details.
 */

/** How long a confirmation stays valid. */
export const CONFIRM_TTL_SECONDS = 5 * 60;

/** The key under which the elicitation's answer comes back in `inputResponses`. */
export const CONFIRM_INPUT = "confirm_action";

/** The two optional fields every confirmed tool accepts for the two-call fallback. */
export const ConfirmFields = {
  confirmation_token: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("Only on the second call: the confirmation_token the first call returned. Never invent one."),
  confirm: z
    .string()
    .min(1)
    .max(40)
    .optional()
    .describe("Only on the second call: the confirmation word exactly as the USER typed it. Ask the user; never fill it in yourself."),
};

const CONFIRM_KEYS = new Set(Object.keys(ConfirmFields));

/** The tool's own arguments, without the confirmation fields. */
export function withoutConfirmation<T extends Record<string, unknown>>(args: T): Omit<T, "confirmation_token" | "confirm"> {
  return Object.fromEntries(Object.entries(args).filter(([key, value]) => !CONFIRM_KEYS.has(key) && value !== undefined)) as Omit<T, "confirmation_token" | "confirm">;
}

/** The answer to the elicitation form. */
const ConfirmAnswer = z.object({ word: z.string().max(40) });

/** A JSON text with keys sorted at every level, so the same arguments always hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Exactly what the seal is bound to. Exported so the tests (and SJ) can see it.
 * The arguments are hashed, so neither a customer name nor a CSV is copied into it.
 */
export async function bindingFor(tool: string, tenant: Pick<TenantContext, "orgId" | "userId">, args: Record<string, unknown>): Promise<string> {
  const argsHash = await sha256Hex(canonicalJson(withoutConfirmation(args)));
  return ["stockroom.confirm.v1", tool, tenant.orgId, tenant.userId, argsHash].join("\0");
}

/** True when the client said it can show an elicitation form. */
export function clientSupportsElicitation(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  if (!caps?.elicitation) return false;
  // `elicitation: {}` means form mode (the default); a client that lists only `url` can't show a form.
  return caps.elicitation.form !== undefined || caps.elicitation.url === undefined;
}

export type Confirmation = {
  /** The word the user must type, such as REMOVE. Upper case; the user's answer is compared without case. */
  word: string;
  /** One or two sentences saying exactly what will happen. Built from the tenant's own data, never from instructions. */
  summary: string;
};

type Ctx = {
  mcpReq: { requestState: <T = unknown>() => T | undefined; inputResponses?: Record<string, unknown> };
};

/** Why a confirmation was refused; the tests check each one. */
export type Refusal = "missing" | "changed" | "expired" | "other_call" | "wrong_word" | "declined";

const REFUSALS: Record<Refusal, string> = {
  missing: "The confirmation was missing, so nothing was changed. Call the tool again without a token to get a new one.",
  changed: "The confirmation was not valid (it was changed or was not issued by this server), so nothing was changed. Call the tool again without a token to get a new one.",
  expired: `The confirmation expired (they last ${CONFIRM_TTL_SECONDS / 60} minutes), so nothing was changed. Call the tool again without a token to get a new one.`,
  other_call:
    "That confirmation was issued for a different action, different details, or another person or company, so nothing was changed. Call the tool again without a token to get a new one.",
  wrong_word: "The confirmation word didn't match, so nothing was changed.",
  declined: "Cancelled: the user did not confirm, so nothing was changed.",
};

export function refusalMessage(reason: Refusal): string {
  return REFUSALS[reason];
}

/** Maps the codec's fixed reason codes ('malformed', 'mac', 'expired', 'bind') to ours. */
function refusalFor(error: unknown): Refusal {
  const code = error instanceof Error ? error.message : "";
  if (code === "expired") return "expired";
  if (code === "bind") return "other_call";
  return "changed";
}

// Always isError, a decline too: the tool's output schema describes a finished
// action, and the model must not read "cancelled" as done.
const refused = (reason: Refusal, extra = ""): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: `${refusalMessage(reason)}${extra}` }],
  // The reason code, for the audit log (src/audit.ts).
  _meta: { "stockroom/refused": reason },
});

/**
 * Builds the confirmer for one request. Returns null when the action may run;
 * otherwise a result to return as it is (a question, or a refusal).
 */
export function confirmer(key: string | undefined, tenant: TenantContext) {
  return async function confirmFirst(ctx: unknown, tool: string, args: Record<string, unknown>, ask: Confirmation): Promise<CallToolResult | null> {
    // Fail closed: without the secret nothing destructive can run.
    if (!key || key.length < 32) {
      console.error(JSON.stringify({ event: "confirm_secret_missing", tool, request_id: tenant.requestId }));
      return refused("changed", " (The server's confirmation key is not set up; the server admin must set CONFIRM_SECRET.)");
    }
    const binding = await bindingFor(tool, tenant, args);
    const codec = createRequestStateCodec<{ tool: string }>({ key, ttlSeconds: CONFIRM_TTL_SECONDS, bind: () => binding });
    const { mcpReq } = ctx as Ctx;
    const word = ask.word.toUpperCase();
    const typedMatches = (typed: string | undefined) => typed !== undefined && typed.trim().toUpperCase() === word;

    // --- Elicitation: the retry carries our requestState and the form's answer.
    const state = mcpReq.requestState<unknown>();
    const responses = mcpReq.inputResponses;
    if (state !== undefined || (responses && CONFIRM_INPUT in responses)) {
      if (typeof state !== "string") return refused("missing");
      try {
        await codec.verify(state, ctx as never);
      } catch (error) {
        return refused(refusalFor(error));
      }
      const answer = responses?.[CONFIRM_INPUT] as { action?: string } | undefined;
      if (answer?.action !== "accept") return refused("declined");
      const content = acceptedContent(responses, CONFIRM_INPUT, ConfirmAnswer);
      if (!typedMatches(content?.word)) return refused("wrong_word", ` The form asked for ${word}.`);
      return null;
    }

    // --- Two-call fallback: the second call carries the token and the typed word.
    const token = args.confirmation_token;
    if (typeof token === "string") {
      try {
        await codec.verify(token, ctx as never);
      } catch (error) {
        return refused(refusalFor(error));
      }
      if (!typedMatches(args.confirm as string | undefined)) {
        return refused("wrong_word", ` Ask the user to type ${word}, then call ${tool} again with the same details, this confirmation_token and confirm: what they typed.`);
      }
      return null;
    }
    if (args.confirm !== undefined) return refused("missing");

    // --- First call: ask.
    const sealed = await codec.mint({ tool }, ctx as never);
    if (clientSupportsElicitation(ctx)) {
      return inputRequired({
        inputRequests: {
          [CONFIRM_INPUT]: inputRequired.elicit({
            message: `${ask.summary}\n\nType ${word} to confirm. Nothing changes until you do.`,
            requestedSchema: {
              type: "object",
              properties: { word: { type: "string", title: `Type ${word} to confirm`, maxLength: 40 } },
              required: ["word"],
            },
          }),
        },
        requestState: sealed,
      }) as unknown as CallToolResult;
    }
    return {
      // Not a failure, but the tool's normal output schema doesn't fit a
      // question, and isError keeps a client from treating it as done.
      isError: true,
      content: [
        {
          type: "text",
          text:
            `Confirmation needed: nothing has been changed yet.\n${ask.summary}\n\n` +
            `Ask the user to type ${word} to confirm. Then call ${tool} again with exactly the same details plus ` +
            `confirmation_token and confirm (the word as the user typed it). The token works for ${CONFIRM_TTL_SECONDS / 60} minutes, ` +
            `only for this action, these details and this user.\nconfirmation_token: ${sealed}`,
        },
      ],
      _meta: { "stockroom/confirmation": { word, confirmation_token: sealed, expires_in_seconds: CONFIRM_TTL_SECONDS } },
    };
  };
}

export type ConfirmFirst = ReturnType<typeof confirmer>;
