import { z } from "zod";
import type { Db } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

/**
 * Each company's own settings (book lesson 19.11), stored in Neon under
 * row-level security (migration 0009) and cached in Workers KV under
 * tenantKey(ctx, "settings"), "org:<orgId>:settings".
 *
 * Neon is the source of truth. The cache holds a copy for up to five minutes
 * and an update deletes it. KV is eventually consistent, so another Cloudflare
 * location may still serve the old copy for up to about a minute after an
 * update (TENANCY.md).
 */

/** Currencies a company may report in. Order amounts are stored in PKR and are not converted. */
export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR"] as const;

export const SETTINGS_DEFAULTS = { currency: "PKR", fiscal_year_start_month: 7, large_order_threshold: 0, monthly_sales_target: 100_000 } as const;

const CACHE_TTL_SECONDS = 300;

export const CompanySettings = z.object({
  currency: z.enum(CURRENCIES),
  fiscal_year_start_month: z.number().int().min(1).max(12),
  /** Stored in the column sales_threshold; renamed in step 17 because models confused it with monthly_sales_target. */
  large_order_threshold: z.number().min(0),
  /** Step 15: the monthly sales total (PKR) that fires sales.threshold_reached once a month. 0 = off. */
  monthly_sales_target: z.number().min(0),
  /** saved: an admin saved these. default: the company has never saved any. */
  source: z.enum(["saved", "default"]),
  updated_at: z.string().nullable(),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

export const UpdateSettingsInput = z.strictObject({
  currency: z.enum(CURRENCIES).optional().describe("ISO currency code for reports, e.g. PKR. Existing order amounts are not converted."),
  fiscal_year_start_month: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe("Month the fiscal year starts, 1 = January to 12 = December. Pakistan's starts in July (7)."),
  large_order_threshold: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .optional()
    .describe("Order total in PKR (the currency orders are stored in) at or above which a sale counts as large. 0 to 1,000,000,000."),
  monthly_sales_target: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .optional()
    .describe(
      "Monthly sales total in PKR. The order that takes a month's sales from below it to at or above it sends the " +
        "sales.threshold_reached event, once per month. 0 turns the event off. 0 to 1,000,000,000.",
    ),
});
export type UpdateSettingsArgs = z.infer<typeof UpdateSettingsInput>;

// What the cache stores: the company it belongs to, checked again on every
// read, so a key mix-up can never hand one company another's settings.
const Cached = z.strictObject({ org: z.string(), settings: CompanySettings });

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: number; monthly_sales_target: number; updated_at: Date | string };

function fromRow(row: Row | undefined): CompanySettings {
  if (!row) return { ...SETTINGS_DEFAULTS, source: "default", updated_at: null };
  return CompanySettings.parse({
    currency: row.currency,
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    large_order_threshold: Number(row.sales_threshold),
    monthly_sales_target: Number(row.monthly_sales_target),
    source: "saved",
    updated_at: new Date(row.updated_at).toISOString(),
  });
}

const COLUMNS =
  "currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, monthly_sales_target::float8 AS monthly_sales_target, updated_at";

/** Reads the company's settings row. Runs inside the tenant's transaction (row-level security applies). */
export async function readSettings(db: Db, orgId: string): Promise<CompanySettings> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
  return fromRow(rows[0]);
}

/**
 * Saves the fields given and keeps the others (saved values, or the defaults
 * for a company that never saved any). One statement, inside the tenant's
 * read-write transaction.
 */
export async function saveSettings(db: Db, ctx: TenantContext, args: UpdateSettingsArgs): Promise<CompanySettings> {
  const { rows } = await db.query<Row>(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by)
     VALUES ($1, COALESCE($2, $6), COALESCE($3::smallint, $7::smallint), COALESCE($4::numeric, $8::numeric), COALESCE($9::numeric, $10::numeric), $5)
     ON CONFLICT (org_id) DO UPDATE SET
       currency                = COALESCE($2, company_settings.currency),
       fiscal_year_start_month = COALESCE($3::smallint, company_settings.fiscal_year_start_month),
       sales_threshold         = COALESCE($4::numeric, company_settings.sales_threshold),
       monthly_sales_target    = COALESCE($9::numeric, company_settings.monthly_sales_target),
       updated_by              = $5,
       updated_at              = now()
     RETURNING ${COLUMNS}`,
    [
      ctx.orgId,
      args.currency ?? null,
      args.fiscal_year_start_month ?? null,
      args.large_order_threshold ?? null,
      ctx.userId,
      SETTINGS_DEFAULTS.currency,
      SETTINGS_DEFAULTS.fiscal_year_start_month,
      SETTINGS_DEFAULTS.large_order_threshold,
      args.monthly_sales_target ?? null,
      SETTINGS_DEFAULTS.monthly_sales_target,
    ],
  );
  return fromRow(rows[0]);
}

/** The cache key for the caller's company. Built only from the verified context. */
export const settingsKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

/** Returns the cached settings for this company, or null on a miss, a bad entry or a KV failure. */
export async function cachedSettings(kv: KVNamespace, ctx: TenantContext): Promise<CompanySettings | null> {
  try {
    const parsed = Cached.safeParse(await kv.get(settingsKey(ctx), "json"));
    return parsed.success && parsed.data.org === ctx.orgId ? parsed.data.settings : null;
  } catch {
    return null; // the cache is an optimisation: on any failure, read Neon
  }
}

export async function cacheSettings(kv: KVNamespace, ctx: TenantContext, settings: CompanySettings): Promise<void> {
  try {
    await kv.put(settingsKey(ctx), JSON.stringify({ org: ctx.orgId, settings }), { expirationTtl: CACHE_TTL_SECONDS });
  } catch {
    // Not fatal: the next read goes to Neon again.
  }
}

/** Deletes the cached copy. Returns false if KV refused, so the caller can say the old copy may linger until it expires. */
export async function clearCachedSettings(kv: KVNamespace, ctx: TenantContext): Promise<boolean> {
  try {
    await kv.delete(settingsKey(ctx));
    return true;
  } catch {
    return false;
  }
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function settingsAsText(s: CompanySettings): string {
  const origin = s.source === "default" ? "These are the defaults: no admin has saved this company's settings yet." : `Last saved ${s.updated_at}.`;
  return [
    `Currency: ${s.currency} (a reporting label; order amounts are stored in PKR and not converted)`,
    `Fiscal year starts: ${MONTHS[s.fiscal_year_start_month - 1]}`,
    `Large-order threshold: orders of ${s.large_order_threshold.toLocaleString("en-US")} PKR or more count as large sales`,
    s.monthly_sales_target > 0
      ? `Monthly sales target: ${s.monthly_sales_target.toLocaleString("en-US")} PKR (the sales.threshold_reached event fires once a month when sales reach it)`
      : "Monthly sales target: off (no sales.threshold_reached events)",
    origin,
  ].join("\n");
}
