import { env } from "cloudflare:workers";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { bindingFor, canonicalJson, CONFIRM_INPUT, refusalMessage } from "../src/confirmations";
import type { TenantContext } from "../src/tenant";
import { addMember, callToolOnceAs, confirmationOf, sendAs, signUp, text } from "./helpers";

/**
 * Step 16, SECURITY.md R2 (unconfirmed destructive action) and R7
 * (confirmation replay). remove_member is the example: it is destructive, and
 * it needs only D1, so each test gets its own fresh company.
 */

const tenantOf = (user: { userId: string; personalOrgId: string }, role: "admin" | "member" = "admin"): TenantContext => ({
  userId: user.userId,
  orgId: user.personalOrgId,
  role,
  tier: "shared",
  requestId: "req_confirm",
});

/** A company with an admin (Alice) and a member (Amir) she may remove. */
async function company(label = "Alice") {
  const admin = await signUp(label);
  const member = await signUp("Amir");
  await addMember(admin.personalOrgId, member.userId, "member");
  return { admin, member, as: tenantOf(admin) };
}

async function isMember(orgId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT 1 AS yes FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).first();
  return row !== null;
}

const remove = (as: TenantContext, args: Record<string, unknown>) => callToolOnceAs(as, "remove_member", args);

/** A client that can show forms (declares elicitation). */
const WITH_FORMS = { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const withForms = (as: TenantContext, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  sendAs(as, "tools/call", { name: "remove_member", arguments: args, ...extra }, "remove_member", WITH_FORMS);

describe("what the seal is bound to", () => {
  it("binds the tool, the company, the user and a hash of the arguments, and nothing else", async () => {
    const binding = await bindingFor("remove_member", { orgId: "org_a", userId: "user_1" }, { email: "amir@example.test", confirm: "x", confirmation_token: "y" });
    const parts = binding.split("\0");
    expect(parts.slice(0, 4)).toEqual(["stockroom.confirm.v1", "remove_member", "org_a", "user_1"]);
    expect(parts[4]).toMatch(/^[0-9a-f]{64}$/);
    expect(parts).toHaveLength(5);
    // The confirmation fields are not part of the arguments, and key order doesn't matter.
    expect(binding).toBe(await bindingFor("remove_member", { orgId: "org_a", userId: "user_1" }, { email: "amir@example.test" }));
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    // The email itself never appears in the binding (only its hash).
    expect(binding).not.toContain("amir");
  });
});

describe("two-call confirmation (clients without forms)", () => {
  it("first call changes nothing and returns a sealed token and the word", async () => {
    const { member, as } = await company();
    const first = await remove(as, { email: member.email });
    const asked = confirmationOf(first)!;
    expect(asked.word).toBe("REMOVE");
    expect(asked.confirmation_token).toMatch(/^v1\./);
    expect(text(first)).toContain(`Remove ${member.email}`);
    expect(text(first)).toMatch(/nothing has been changed/i);
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("the second call with the token and the word typed by the user runs it", async () => {
    const { member, as } = await company();
    const { confirmation_token } = confirmationOf(await remove(as, { email: member.email }))!;
    const done = await remove(as, { email: member.email, confirmation_token, confirm: " remove " });
    expect(done.isError).toBeFalsy();
    expect(await isMember(as.orgId, member.userId)).toBe(false);
  });

  it("refuses a missing token (a confirm word alone)", async () => {
    const { member, as } = await company();
    const result = await remove(as, { email: member.email, confirm: "REMOVE" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(refusalMessage("missing"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("refuses a changed token", async () => {
    const { member, as } = await company();
    const { confirmation_token } = confirmationOf(await remove(as, { email: member.email }))!;
    const [v, body, mac] = confirmation_token.split(".");
    const flipped = `${v}.${body!.slice(0, -2)}${body!.slice(-2) === "AA" ? "AB" : "AA"}.${mac}`;
    const result = await remove(as, { email: member.email, confirmation_token: flipped, confirm: "REMOVE" });
    expect(text(result)).toBe(refusalMessage("changed"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("refuses an expired token", async () => {
    const { member, as } = await company();
    // Sealed with the real key and the right binding, but already past its expiry.
    const binding = await bindingFor("remove_member", as, { email: member.email });
    const old = createRequestStateCodec({ key: env.CONFIRM_SECRET, ttlSeconds: -60, bind: () => binding });
    const expired = await old.mint({ tool: "remove_member" }, {} as never);
    const result = await remove(as, { email: member.email, confirmation_token: expired, confirm: "REMOVE" });
    expect(text(result)).toBe(refusalMessage("expired"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("refuses a token sealed with another key", async () => {
    const { member, as } = await company();
    const binding = await bindingFor("remove_member", as, { email: member.email });
    const forged = await createRequestStateCodec({ key: "an-attacker-key-that-is-at-least-32-bytes-long", bind: () => binding }).mint({ tool: "remove_member" }, {} as never);
    const result = await remove(as, { email: member.email, confirmation_token: forged, confirm: "REMOVE" });
    expect(text(result)).toBe(refusalMessage("changed"));
  });

  it("refuses a token for other arguments (confirm Amir, then send someone else)", async () => {
    const { admin, member, as } = await company();
    const other = await signUp("Bina");
    await addMember(admin.personalOrgId, other.userId, "member");
    const { confirmation_token } = confirmationOf(await remove(as, { email: member.email }))!;
    const result = await remove(as, { email: other.email, confirmation_token, confirm: "REMOVE" });
    expect(text(result)).toBe(refusalMessage("other_call"));
    expect(await isMember(as.orgId, other.userId)).toBe(true);
  });

  it("refuses a token for another tool", async () => {
    const { member, as } = await company();
    const { confirmation_token } = confirmationOf(await remove(as, { email: member.email }))!;
    const result = await callToolOnceAs(as, "update_company_playbook", { monthly_order_target: 5, confirmation_token, confirm: "SAVE" });
    expect(text(result)).toBe(refusalMessage("other_call"));
  });

  it("refuses a token replayed by another admin of the same company", async () => {
    const { admin, member, as } = await company();
    const second = await signUp("Saad");
    await addMember(admin.personalOrgId, second.userId, "admin");
    const { confirmation_token } = confirmationOf(await remove(as, { email: member.email }))!;
    const result = await remove({ ...as, userId: second.userId }, { email: member.email, confirmation_token, confirm: "REMOVE" });
    expect(text(result)).toBe(refusalMessage("other_call"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("refuses a token replayed by an admin of another company, even for the same email", async () => {
    const a = await company("Alice");
    const b = await company("Bilal");
    // Amir-in-B is also in A's company, so the email is valid there too.
    await addMember(a.admin.personalOrgId, b.member.userId, "member");
    const { confirmation_token } = confirmationOf(await remove(a.as, { email: b.member.email }))!;
    const result = await remove(b.as, { email: b.member.email, confirmation_token, confirm: "REMOVE" });
    expect(text(result)).toBe(refusalMessage("other_call"));
    expect(await isMember(b.as.orgId, b.member.userId)).toBe(true);
    expect(await isMember(a.as.orgId, b.member.userId)).toBe(true);
  });

  it("refuses the wrong word", async () => {
    const { member, as } = await company();
    const { confirmation_token } = confirmationOf(await remove(as, { email: member.email }))!;
    const result = await remove(as, { email: member.email, confirmation_token, confirm: "yes" });
    expect(text(result)).toContain(refusalMessage("wrong_word"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("asks nothing of a member, who is refused by role before any question", async () => {
    const { member, admin } = await company();
    const result = await remove(tenantOf({ userId: member.userId, personalOrgId: admin.personalOrgId }, "member"), { email: admin.email });
    expect(confirmationOf(result)).toBeUndefined();
    expect(text(result)).toMatch(/^403 Forbidden/);
  });
});

describe("elicitation (clients with forms)", () => {
  it("answers input_required with a form that asks only for the word, and a sealed requestState", async () => {
    const { member, as } = await company();
    const { result } = await withForms(as, { email: member.email });
    expect(result!.resultType).toBe("input_required");
    const ask = result!.inputRequests[CONFIRM_INPUT];
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.message).toContain(`Remove ${member.email}`);
    expect(ask.params.message).toContain("Type REMOVE to confirm");
    // Only a confirmation word: never a password, token or card field.
    expect(Object.keys(ask.params.requestedSchema.properties)).toEqual(["word"]);
    expect(JSON.stringify(ask.params.requestedSchema)).not.toMatch(/password|token|card|cvv|iban/i);
    expect(result!.requestState).toMatch(/^v1\./);
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("runs once the user accepts and types the word", async () => {
    const { member, as } = await company();
    const { requestState } = (await withForms(as, { email: member.email })).result!;
    const inputResponses = { [CONFIRM_INPUT]: { action: "accept", content: { word: "REMOVE" } } };
    const { result } = await withForms(as, { email: member.email }, { requestState, inputResponses });
    expect(result!.isError).toBeFalsy();
    expect(await isMember(as.orgId, member.userId)).toBe(false);
  });

  it("does nothing when the user declines", async () => {
    const { member, as } = await company();
    const { requestState } = (await withForms(as, { email: member.email })).result!;
    const { result } = await withForms(as, { email: member.email }, { requestState, inputResponses: { [CONFIRM_INPUT]: { action: "decline" } } });
    expect(text(result!)).toBe(refusalMessage("declined"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("refuses an answer without its requestState", async () => {
    const { member, as } = await company();
    const inputResponses = { [CONFIRM_INPUT]: { action: "accept", content: { word: "REMOVE" } } };
    const { result } = await withForms(as, { email: member.email }, { inputResponses });
    expect(text(result!)).toBe(refusalMessage("missing"));
    expect(await isMember(as.orgId, member.userId)).toBe(true);
  });

  it("refuses a requestState replayed by an admin of another company", async () => {
    const a = await company("Alice");
    const b = await company("Bilal");
    await addMember(a.admin.personalOrgId, b.member.userId, "member");
    const { requestState } = (await withForms(a.as, { email: b.member.email })).result!;
    const inputResponses = { [CONFIRM_INPUT]: { action: "accept", content: { word: "REMOVE" } } };
    const { result } = await withForms(b.as, { email: b.member.email }, { requestState, inputResponses });
    expect(text(result!)).toBe(refusalMessage("other_call"));
    expect(await isMember(b.as.orgId, b.member.userId)).toBe(true);
  });

  it("refuses a requestState with changed arguments", async () => {
    const { admin, member, as } = await company();
    const other = await signUp("Bina");
    await addMember(admin.personalOrgId, other.userId, "member");
    const { requestState } = (await withForms(as, { email: member.email })).result!;
    const inputResponses = { [CONFIRM_INPUT]: { action: "accept", content: { word: "REMOVE" } } };
    const { result } = await withForms(as, { email: other.email }, { requestState, inputResponses });
    expect(text(result!)).toBe(refusalMessage("other_call"));
    expect(await isMember(as.orgId, other.userId)).toBe(true);
  });
});

describe("every destructive tool confirms first", () => {
  it("each tool marked destructive (and each irreversible one) says it asks, and takes the two confirmation fields", async () => {
    const { as } = await company();
    const { result } = await sendAs(as, "tools/list", {});
    const tools = result!.tools as { name: string; description: string; annotations: { destructiveHint?: boolean }; inputSchema: { properties: Record<string, unknown> } }[];
    const confirming = tools.filter((t) => "confirmation_token" in t.inputSchema.properties).map((t) => t.name).sort();
    expect(confirming).toEqual(
      ["add_policy_document", "approve_report", "bulk_import_orders", "cancel_sales_report", "clear_draft", "remove_member", "update_company_playbook", "update_company_settings"].sort(),
    );
    for (const tool of tools.filter((t) => t.annotations.destructiveHint)) expect(confirming, tool.name).toContain(tool.name);
    for (const tool of tools.filter((t) => confirming.includes(t.name))) expect(tool.description, tool.name).toMatch(/confirm first/);
  });
});
