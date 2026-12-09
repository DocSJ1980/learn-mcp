import { createClient, forTenant } from "./db";
import { copyDemoData, type SeedResult } from "./demo-seed";
import { DEDICATED_BINDING, SHARED_BINDING } from "./tenant-databases";
import type { TenantContext } from "./tenant";
import { connectionFor, type TenantRouter } from "./tenant-router";

/**
 * Demo mode (DEMO_MODE): so a judge or a client can try the server without
 * anyone running an operator script.
 *
 * - A new account's company is named after the email (companyNameFromEmail).
 * - If the person chose the enterprise plan on the sign-up page, the company is
 *   placed on the dedicated database (a tenants catalog row).
 * - The company starts empty. The first time a tool needs data, it says so and
 *   offers sample data; only if the user agrees is load_sample_data called.
 *
 * All of it runs as the connector role (stockroom_app) through the same two
 * Hyperdrive configs the tools use, under row-level security (migration 0016).
 * Off when DEMO_MODE isn't "true": the operator seeds and places companies.
 */

export const DEMO_PLANS = ["shared", "enterprise"] as const;
export type DemoPlan = (typeof DEMO_PLANS)[number];

/** The dedicated database that self-serve enterprise sign-ups are placed on. */
export const DEMO_ENTERPRISE_BINDING = "HYPERDRIVE_RETAILER";

export function isDemoMode(env: Pick<Env, "DEMO_MODE">): boolean {
  return env.DEMO_MODE === "true";
}

// Personal mailboxes: their domain says nothing about the company.
const PERSONAL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com",
  "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com", "gmx.com", "zoho.com", "yandex.com",
]);

const titleCase = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * A company name from an email: "sana@acme-foods.com" → "Acme Foods";
 * "sana.khan@gmail.com" → "Sana Khan's company". Letters, digits and spaces
 * only, at most 60 characters.
 */
export function companyNameFromEmail(email: string): string {
  const [local = "", domain = ""] = email.toLowerCase().split("@");
  const words = (text: string) =>
    text
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map(titleCase)
      .join(" ")
      .slice(0, 48);
  if (domain && !PERSONAL_DOMAINS.has(domain)) {
    // Drop the top-level domain, and a second-level one such as .com.pk or .co.uk.
    const labels = domain.split(".").slice(0, -1);
    if (labels.length > 1 && ["com", "co", "org", "net", "gov", "edu", "ac"].includes(labels.at(-1)!)) labels.pop();
    const label = labels.join(" ") || domain;
    const name = words(label.replace(/^(www|mail)\s/, ""));
    if (name) return name;
  }
  return `${words(local) || "My"}'s company`;
}

/** Records where a brand-new company's data lives. A shared-tier company needs no row. */
export async function placeDemoCompany(env: Env, orgId: string, plan: DemoPlan): Promise<{ plan: DemoPlan; binding: string }> {
  if (plan !== "enterprise") return { plan, binding: SHARED_BINDING };
  if (!DEDICATED_BINDING.test(DEMO_ENTERPRISE_BINDING)) throw new Error("Bad enterprise binding.");
  // The catalog lives in the shared database. Inserted with the company set,
  // so the policy's WITH CHECK accepts this company's row and no other.
  await forTenant(
    { databaseUrl: env.HYPERDRIVE.connectionString, orgId },
    (db) => db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)", [orgId, DEMO_ENTERPRISE_BINDING]),
    { readOnly: false },
  );
  return { plan, binding: DEMO_ENTERPRISE_BINDING };
}

/** Copies the sample data into the caller's company, in the database it lives in. */
export async function loadSampleData(env: Env, tenant: Pick<TenantContext, "orgId">, router: TenantRouter): Promise<SeedResult> {
  const client = createClient(connectionFor(env, await router.placement(tenant.orgId)));
  await client.connect();
  try {
    // copyDemoData runs its own transaction and sets the company itself.
    return await copyDemoData(client, tenant.orgId);
  } finally {
    await client.end().catch(() => {});
  }
}
