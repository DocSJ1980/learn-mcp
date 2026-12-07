import { createClient } from "./db";
import { copyDemoData, type SeedResult } from "./demo-seed";
import { DEDICATED_BINDING, SHARED_BINDING } from "./tenant-databases";

/**
 * Demo provisioning (DEMO_MODE): what a new account gets at sign-up on a demo
 * deployment, so a judge or a client trying the server sees data at once
 * without anyone running an operator script.
 *
 * - Its personal company is named after the email (companyNameFromEmail).
 * - If the person chose the enterprise plan on the sign-up page, the company
 *   is placed on the dedicated database (a tenants catalog row).
 * - The demo sales data is copied into the company, in the database it lives in.
 *
 * All of it runs as stockroom_provisioner (migration 0010), through its own
 * Hyperdrive configs, never as the connector the tools use. That role can only
 * insert, row-level security binds it, and it can't change an existing
 * company's tier. Off when DEMO_MODE isn't "true": then a new company starts
 * empty and the operator seeds and places it with the scripts.
 */

export const DEMO_PLANS = ["shared", "enterprise"] as const;
export type DemoPlan = (typeof DEMO_PLANS)[number];

/** The dedicated database that self-serve enterprise sign-ups are placed on. */
export const DEMO_ENTERPRISE_BINDING = "HYPERDRIVE_RETAILER";

/** The provisioner's Hyperdrive binding for a tenant database: PROVISION_ + the tools' binding name. */
export const provisionerBinding = (binding: string) => `PROVISION_${binding}`;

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

function hyperdrive(env: Env, name: string): string {
  const binding = (env as unknown as Record<string, unknown>)[name];
  if (typeof binding !== "object" || binding === null || typeof (binding as Hyperdrive).connectionString !== "string") {
    throw new Error(`The provisioner binding ${name} is not configured.`);
  }
  return (binding as Hyperdrive).connectionString;
}

async function withProvisioner<T>(env: Env, binding: string, work: (client: ReturnType<typeof createClient>) => Promise<T>): Promise<T> {
  const client = createClient(hyperdrive(env, provisionerBinding(binding)));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export type Provisioned = { plan: DemoPlan; binding: string; seeded: SeedResult };

/**
 * Places and seeds a brand-new company. Called once, right after its creation.
 * A failure is thrown to the caller, which logs it and lets the sign-up
 * succeed: the company then starts empty on the shared tier.
 */
export async function provisionDemoCompany(env: Env, orgId: string, plan: DemoPlan): Promise<Provisioned> {
  let binding = SHARED_BINDING;
  if (plan === "enterprise") {
    binding = DEMO_ENTERPRISE_BINDING;
    if (!DEDICATED_BINDING.test(binding)) throw new Error("Bad enterprise binding.");
    // The catalog lives in the shared database. Inserted with the company set,
    // so the policy's WITH CHECK accepts this company's row and no other.
    await withProvisioner(env, SHARED_BINDING, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        await client.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)", [orgId, binding]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
  }
  // copyDemoData runs its own transaction and sets the company itself.
  const seeded = await withProvisioner(env, binding, (client) => copyDemoData(client, orgId));
  return { plan, binding, seeded };
}
