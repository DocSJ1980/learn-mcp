import { z } from "zod";
import type { Db } from "./db";

/**
 * describe_schema's data: tables, columns, keys and constraints, read from the
 * Postgres catalog with fixed SQL, plus how many rows the caller's company has
 * in each table. The table list below is fixed: the model can't name a table.
 */

const NORMALIZED = ["categories", "customers", "products", "orders", "order_items"] as const;
const STAGING = ["flat_sales", "order_lines_1nf", "orders_2nf", "products_2nf", "order_lines_2nf"] as const;

// One count per table for the caller's company ($1). Written out in full: table
// names can't be query parameters, and these never come from the model.
const ROW_COUNTS = `
  SELECT 'public.categories'          AS t, count(*)::int AS n FROM categories              WHERE org_id = $1
  UNION ALL SELECT 'public.customers',          count(*)::int FROM customers                WHERE org_id = $1
  UNION ALL SELECT 'public.products',           count(*)::int FROM products                 WHERE org_id = $1
  UNION ALL SELECT 'public.orders',             count(*)::int FROM orders                   WHERE org_id = $1
  UNION ALL SELECT 'public.order_items',        count(*)::int FROM order_items              WHERE org_id = $1
  UNION ALL SELECT 'staging.flat_sales',        count(*)::int FROM staging.flat_sales       WHERE org_id = $1
  UNION ALL SELECT 'staging.order_lines_1nf',   count(*)::int FROM staging.order_lines_1nf  WHERE org_id = $1
  UNION ALL SELECT 'staging.orders_2nf',        count(*)::int FROM staging.orders_2nf       WHERE org_id = $1
  UNION ALL SELECT 'staging.products_2nf',      count(*)::int FROM staging.products_2nf     WHERE org_id = $1
  UNION ALL SELECT 'staging.order_lines_2nf',   count(*)::int FROM staging.order_lines_2nf  WHERE org_id = $1`;

// Columns and constraints of the listed tables ($1 = array of 'schema.table').
const COLUMNS = `
  SELECT n.nspname || '.' || c.relname AS t, a.attname::text AS name,
         format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable
  FROM pg_attribute a
  JOIN pg_class c     ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname || '.' || c.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY t, a.attnum`;

const CONSTRAINTS = `
  SELECT n.nspname || '.' || c.relname AS t, k.contype AS kind,
         (SELECT array_agg(a.attname::text ORDER BY x.i)
            FROM unnest(k.conkey) WITH ORDINALITY AS x(attnum, i)
            JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.attnum) AS columns,
         fn.nspname || '.' || f.relname AS ref_table,
         (SELECT array_agg(a.attname::text ORDER BY x.i)
            FROM unnest(k.confkey) WITH ORDINALITY AS x(attnum, i)
            JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = x.attnum) AS ref_columns,
         pg_get_constraintdef(k.oid) AS definition
  FROM pg_constraint k
  JOIN pg_class c     ON c.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_class f     ON f.oid = k.confrelid
  LEFT JOIN pg_namespace fn ON fn.oid = f.relnamespace
  WHERE n.nspname || '.' || c.relname = ANY($1) AND k.contype IN ('p', 'f', 'u', 'c')
  ORDER BY t, k.contype, k.conname`;

const COMMENTS = `
  SELECT n.nspname || '.' || c.relname AS t, obj_description(c.oid, 'pg_class') AS comment
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname || '.' || c.relname = ANY($1)`;

export const TableSchema = z.object({
  table: z.string(),
  description: z.string().nullable(),
  rows_in_your_company: z.number().int(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  primary_key: z.array(z.string()),
  foreign_keys: z.array(z.object({ columns: z.array(z.string()), references: z.string(), references_columns: z.array(z.string()) })),
  unique: z.array(z.array(z.string())),
  checks: z.array(z.string()),
});
export const SchemaDescription = z.object({ tables: z.array(TableSchema) });
export type SchemaDescription = z.infer<typeof SchemaDescription>;

export async function describeSchema(db: Db, orgId: string, includeStaging: boolean): Promise<SchemaDescription> {
  const names = [...NORMALIZED.map((t) => `public.${t}`), ...(includeStaging ? STAGING.map((t) => `staging.${t}`) : [])];
  const [counts, columns, constraints, comments] = await Promise.all([
    db.query<{ t: string; n: number }>(ROW_COUNTS, [orgId]),
    db.query<{ t: string; name: string; type: string; nullable: boolean }>(COLUMNS, [names]),
    db.query<{ t: string; kind: string; columns: string[]; ref_table: string | null; ref_columns: string[] | null; definition: string }>(
      CONSTRAINTS,
      [names],
    ),
    db.query<{ t: string; comment: string | null }>(COMMENTS, [names]),
  ]);

  const tables = names.map((table) => {
    const mine = constraints.rows.filter((k) => k.t === table);
    return {
      table,
      description: comments.rows.find((c) => c.t === table)?.comment ?? null,
      rows_in_your_company: counts.rows.find((c) => c.t === table)?.n ?? 0,
      columns: columns.rows.filter((c) => c.t === table).map(({ name, type, nullable }) => ({ name, type, nullable })),
      primary_key: mine.find((k) => k.kind === "p")?.columns ?? [],
      foreign_keys: mine
        .filter((k) => k.kind === "f")
        .map((k) => ({ columns: k.columns, references: k.ref_table ?? "", references_columns: k.ref_columns ?? [] })),
      unique: mine.filter((k) => k.kind === "u").map((k) => k.columns),
      checks: mine.filter((k) => k.kind === "c").map((k) => k.definition),
    };
  });
  return { tables };
}

export function schemaAsText({ tables }: SchemaDescription): string {
  return tables
    .map((t) => {
      const fks = t.foreign_keys.map((f) => `(${f.columns.join(", ")}) → ${f.references}`).join("; ");
      return [
        `${t.table} (${t.rows_in_your_company} rows in your company)${t.description ? `: ${t.description}` : ""}`,
        `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}`,
        `  primary key: (${t.primary_key.join(", ")})`,
        fks ? `  foreign keys: ${fks}` : "",
        t.unique.length ? `  unique: ${t.unique.map((u) => `(${u.join(", ")})`).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}
