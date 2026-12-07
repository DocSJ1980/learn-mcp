import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { copyDemoData } from "../../src/demo-seed";
import { lexiconVector, TEST_MODEL, toVectorLiteral } from "../../src/embeddings";
import { resolveTenant, type TenantContext } from "../../src/tenant";
import { addMember, signUp } from "../helpers";

/**
 * The cross-tenant suite's two companies (book lesson 19.12), built through
 * the real sign-up, membership and catalog paths:
 *
 * - A, "Shared Traders": shared tier, rows in the shared database.
 * - B, "Big Retail": enterprise tier, its own database (HYPERDRIVE_RETAILER),
 *   with marker rows nobody else has, so one leaked value shows up anywhere.
 *
 * Each has an admin and a member. The tests act as A and try to reach B.
 */

export const B_MARKERS = {
  customer: "ZZ Big Retail Secret Customer",
  email: "secret-buyer@bigretail.test",
  product: "ZZ Big Retail Secret Widget",
  order: "SO-BIGRETAIL-1",
  settingsCurrency: "SAR",
  // Step 8: a policy rule and a product description only B has, both embedded,
  // so a search by meaning that crossed companies would surface them.
  policy: "ZZ Big Retail secret rebate: platinum buyers get 40% off washing powder",
  description: "ZZ Big Retail secret widget for washing clothes and cleaning laundry",
} as const;

type Person = Awaited<ReturnType<typeof signUp>>;
export type Company = {
  orgId: string;
  admin: Person;
  member: Person;
  asAdmin: TenantContext;
  asMember: TenantContext;
};
export type TwoTenants = { a: Company; b: Company; bCustomerId: number; bProductId: number };

async function contextOf(userId: string, orgId: string): Promise<TenantContext> {
  const result = await resolveTenant(env.DB, { sub: userId, org_id: orgId });
  if (!result.ok) throw new Error(result.reason);
  return result.tenant;
}

async function company(label: string, tier: { shared: Client; dedicated?: Client }): Promise<Company> {
  const admin = await signUp(`${label}Admin`);
  const member = await signUp(`${label}Member`);
  await addMember(admin.personalOrgId, member.userId, "member");
  const orgId = admin.personalOrgId;
  if (tier.dedicated) {
    // The platform operator's step (pnpm db:tenant:set): place the company on its own database.
    await tier.shared.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [orgId]);
  }
  await copyDemoData(tier.dedicated ?? tier.shared, orgId);
  return { orgId, admin, member, asAdmin: await contextOf(admin.userId, orgId), asMember: await contextOf(member.userId, orgId) };
}

export async function makeTwoTenants(sharedOwner: Client, retailerOwner: Client): Promise<TwoTenants> {
  const a = await company("SharedTraders", { shared: sharedOwner });
  const b = await company("BigRetail", { shared: sharedOwner, dedicated: retailerOwner });
  if (a.asAdmin.tier !== "shared" || b.asAdmin.tier !== "enterprise") throw new Error("The two companies are not on the two tiers.");

  // B's marker rows, in B's own database, with ids far above anything A's
  // database hands out, so "A guesses B's id" can't hit one of A's own rows.
  // The local owner is a superuser, so no company needs setting.
  const bCustomerId = 987_654;
  const bProductId = 987_653;
  await retailerOwner.query(
    "INSERT INTO customers (customer_id, org_id, name, email, city) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, 'Karachi')",
    [bCustomerId, b.orgId, B_MARKERS.customer, B_MARKERS.email],
  );
  await retailerOwner.query(
    `INSERT INTO products (product_id, org_id, category_id, name, list_price) OVERRIDING SYSTEM VALUE
     SELECT $1, $2, min(category_id), $3, 99999 FROM categories WHERE org_id = $2`,
    [bProductId, b.orgId, B_MARKERS.product],
  );
  await retailerOwner.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, '2026-01-15')", [
    b.orgId,
    B_MARKERS.order,
    bCustomerId,
  ]);
  await retailerOwner.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 7, 99999)", [
    b.orgId,
    B_MARKERS.order,
    bProductId,
  ]);
  await retailerOwner.query(
    "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, $2, 1, 777777, $3)",
    [b.orgId, B_MARKERS.settingsCurrency, b.admin.userId],
  );
  await retailerOwner.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'secret-terms', 'ZZ Secret terms')", [b.orgId]);
  await retailerOwner.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     VALUES ($1, 'secret-terms', 1, $2, $3::vector, $4)`,
    [b.orgId, B_MARKERS.policy, toVectorLiteral(lexiconVector(B_MARKERS.policy)), TEST_MODEL],
  );
  await retailerOwner.query(
    "UPDATE products SET description = $3, description_embedding = $4::vector, description_embedding_model = $5 WHERE org_id = $1 AND product_id = $2",
    [b.orgId, bProductId, B_MARKERS.description, toVectorLiteral(lexiconVector(B_MARKERS.description)), TEST_MODEL],
  );
  return { a, b, bCustomerId, bProductId };
}

/** Every string that would prove a leak of B into A's answers. */
export function leakMarkers(t: TwoTenants): string[] {
  return [...Object.values(B_MARKERS).filter((m) => m !== "SAR"), "777777", "777,777", t.b.orgId, t.b.admin.email, t.b.member.email];
}
