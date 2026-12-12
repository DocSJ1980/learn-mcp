import { z } from "zod";
import type { Auth } from "./auth";
import { listMemberships, ROLES, toRole, type TenantContext } from "./tenant";

/**
 * Companies, invitations and removals (book lesson 18.14).
 *
 * Better Auth's organization endpoints expect a signed-in browser session, not
 * the connector's OAuth token. So these tools write through Better Auth's own
 * database adapter (the same code its endpoints use underneath), always for
 * the company in the verified tenant context, and check the caller's admin
 * role themselves: the role read from D1 on this very request.
 *
 * The invitee accepts on this server's /accept-invitation page, signed in,
 * through Better Auth's accept-invitation endpoint, which also checks that the
 * invitation is theirs and that their email is verified (TENANCY.md).
 */

export type AuthContext = Awaited<Auth["$context"]>;

/** How long an invitation link works. Better Auth's own default. */
export const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

/** Thrown for a request the caller can fix or must accept; the message says which. */
export class CompanyAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompanyAdminError";
  }
}

// --- list_my_companies ------------------------------------------------------

export const MyCompanies = z.object({
  current: z.string(),
  companies: z.array(z.object({ name: z.string(), role: z.enum(ROLES), current: z.boolean() })),
});
export type MyCompanies = z.infer<typeof MyCompanies>;

export async function listMyCompanies(db: D1Database, ctx: TenantContext): Promise<MyCompanies> {
  const memberships = await listMemberships(db, ctx.userId);
  if (memberships.length === 0) return { current: "", companies: [] };
  const ids = memberships.map((m) => m.organizationId);
  const { results } = await db
    .prepare(`SELECT "id", "name" FROM "organization" WHERE "id" IN (${ids.map(() => "?").join(", ")})`)
    .bind(...ids)
    .all<{ id: string; name: string }>();
  const names = new Map(results.map((r) => [r.id, r.name]));
  const companies = memberships.map((m) => ({
    name: names.get(m.organizationId) ?? "(unnamed company)",
    role: toRole(m.role),
    current: m.organizationId === ctx.orgId,
  }));
  return { current: names.get(ctx.orgId) ?? "", companies };
}

export function myCompaniesAsText(result: MyCompanies): string {
  const lines = result.companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
  return [
    `You belong to ${result.companies.length} compan${result.companies.length === 1 ? "y" : "ies"}:`,
    ...lines,
    `This connection works only in ${result.current}. To work in another company, reconnect the Stockroom server ` +
      "in Claude or ChatGPT (disconnect it and connect again) and choose that company when you sign in. " +
      "No tool can switch the company of a connection.",
  ].join("\n");
}

// --- invite_member ----------------------------------------------------------

const Email = z.email().max(254);

export const InviteMemberInput = z.strictObject({
  email: Email.describe("The email address the person signs in with. Only someone signed in with this exact, verified email can accept."),
  role: z.enum(ROLES).default("member").describe("member (default) or admin. Admins can change settings and manage members."),
});
export type InviteMemberArgs = z.infer<typeof InviteMemberInput>;

export const Invitation = z.object({
  email: z.string(),
  role: z.enum(ROLES),
  status: z.enum(["created", "already_pending"]),
  accept_link: z.string(),
  expires_at: z.string(),
});
export type Invitation = z.infer<typeof Invitation>;

type InvitationRow = { id: string; organizationId: string; email: string; role: string | null; status: string; expiresAt: Date };
type UserRow = { id: string; email: string };
type MemberRow = { id: string; organizationId: string; userId: string; role: string };

async function findUserByEmail(auth: AuthContext, email: string): Promise<UserRow | null> {
  return auth.adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
}

async function findMember(auth: AuthContext, orgId: string, userId: string): Promise<MemberRow | null> {
  return auth.adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  });
}

export async function inviteMember(auth: AuthContext, ctx: TenantContext, args: InviteMemberArgs, appUrl: string): Promise<Invitation> {
  const email = args.email.trim().toLowerCase(); // Better Auth stores emails in lower case
  const existingUser = await findUserByEmail(auth, email);
  if (existingUser && (await findMember(auth, ctx.orgId, existingUser.id))) {
    throw new CompanyAdminError(`${email} is already a member of your company. Nothing was changed.`);
  }

  const link = (id: string) => `${appUrl}/accept-invitation?id=${encodeURIComponent(id)}`;
  const pending = (
    await auth.adapter.findMany<InvitationRow>({
      model: "invitation",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "email", value: email },
        { field: "status", value: "pending" },
      ],
    })
  ).find((i) => new Date(i.expiresAt).getTime() > Date.now());
  if (pending) {
    // Calling again doesn't create a second invitation: it hands back the open one.
    return {
      email,
      role: toRole(pending.role ?? "member"),
      status: "already_pending",
      accept_link: link(pending.id),
      expires_at: new Date(pending.expiresAt).toISOString(),
    };
  }

  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const created = await auth.adapter.create<Record<string, unknown>, InvitationRow>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId, // the verified company, never tool input
      email,
      role: args.role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: ctx.userId,
    },
  });
  return { email, role: args.role, status: "created", accept_link: link(created.id), expires_at: expiresAt.toISOString() };
}

export function invitationAsText(i: Invitation): string {
  return [
    i.status === "created" ? `Invitation created for ${i.email} as ${i.role}.` : `${i.email} already has an open invitation (as ${i.role}); here is its link again.`,
    `Accept link (send it to them yourself; this server sends no email): ${i.accept_link}`,
    `It works until ${i.expires_at}, only for someone signed in with ${i.email}, and only once that email is verified on this server.`,
  ].join("\n");
}

// --- remove_member ----------------------------------------------------------

export const RemoveMemberInput = z.strictObject({
  email: Email.describe("The email of the member to remove, as list_company_members shows it."),
});
export type RemoveMemberArgs = z.infer<typeof RemoveMemberInput>;

export const RemovedMember = z.object({ email: z.string(), removed: z.literal(true), revoked_tokens: z.number().int() });
export type RemovedMember = z.infer<typeof RemovedMember>;

/**
 * Removes a member from the caller's company. Their next call to /mcp fails,
 * because every request re-checks membership; their refresh tokens and saved
 * consent for this company are deleted too, so they can't refresh back in.
 */
export async function removeMember(auth: AuthContext, ctx: TenantContext, args: RemoveMemberArgs): Promise<RemovedMember> {
  const email = args.email.trim().toLowerCase();
  const user = await findUserByEmail(auth, email);
  const member = user ? await findMember(auth, ctx.orgId, user.id) : null;
  // The same answer whether the person exists elsewhere or nowhere, so this
  // tool can't be used to find out who has an account on the server.
  if (!user || !member) throw new CompanyAdminError(`${email} is not a member of your company. Nothing was changed.`);
  if (user.id === ctx.userId) {
    throw new CompanyAdminError("You can't remove yourself. Ask another admin of your company to remove you.");
  }
  // No last-admin check is needed: the caller is an admin and can't remove
  // themselves, so the company always keeps at least one admin.

  await auth.adapter.delete({
    model: "member",
    where: [
      { field: "id", value: member.id },
      { field: "organizationId", value: ctx.orgId },
    ],
  });
  // Tokens and consent issued for THIS company (referenceId is the company the
  // person chose when connecting). Their other companies are untouched.
  const scoped = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: ctx.orgId },
  ];
  const revoked =
    (await auth.adapter.deleteMany({ model: "oauthRefreshToken", where: scoped })) +
    (await auth.adapter.deleteMany({ model: "oauthAccessToken", where: scoped }));
  await auth.adapter.deleteMany({ model: "oauthConsent", where: scoped });
  return { email, removed: true, revoked_tokens: revoked };
}

export function removedAsText(r: RemovedMember): string {
  return `${r.email} was removed from your company. Their next request is refused, and ${r.revoked_tokens} of their saved token(s) for this company were deleted.`;
}
