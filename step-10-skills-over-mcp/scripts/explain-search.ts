// Prompt 8: shows how Postgres runs a policy search, and what the vectors cost
// to store (book lesson 19.14, field guide F4).
//
//   pnpm explain:search                                # the dev branch
//   pnpm explain:search --url-env STEP10_DATABASE_URL   # production
//
// Prints three plans for the same company-scoped search search_sales_policy
// runs: as the connector, with the company set (what the tool does); as the
// owner with sequential scans switched off for this transaction only (to show
// what using the HNSW index looks like); and the storage per passage. Nothing
// is changed. Connection strings are never printed.
import { parseArgs } from "node:util";
import { Client } from "pg";
import { DEMO_ORG_ID } from "../src/demo-seed.ts";
import { lexiconVector, toVectorLiteral } from "../src/embeddings.ts";

/** The search as the tool runs it: one company, nearest first. */
const SEARCH = `
  SELECT p.document_id, p.line, 1 - (p.embedding <=> $2::vector) AS similarity
    FROM policy_passages p
   WHERE p.org_id = $1 AND p.embedding_model = $3
   ORDER BY p.embedding <=> $2::vector
   LIMIT 3`;

/** The same search over every company's passages (only the owner, who bypasses row-level security on Neon, can run it): the shape HNSW serves best. */
const ALL_COMPANIES = `
  SELECT p.org_id, p.document_id, p.line, 1 - (p.embedding <=> $2::vector) AS similarity
    FROM policy_passages p
   WHERE $1::text IS NOT NULL AND p.embedding_model = $3
   ORDER BY p.embedding <=> $2::vector
   LIMIT 3`;

async function plan(url: string, settings: string[], sql = SEARCH): Promise<string> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
    for (const s of settings) await client.query(s);
    // Any 1,024-number vector shows the plan; the plan doesn't depend on its values.
    const { rows } = await client.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY ON) ${sql}`, [
      DEMO_ORG_ID,
      toVectorLiteral(lexiconVector("discount for a new customer")),
      "@cf/baai/bge-m3",
    ]);
    await client.query("ROLLBACK");
    // The question's 1,024 numbers would fill the screen; show where they go instead.
    return rows.map((r) => `    ${String(r["QUERY PLAN"]).replace(/'\[[^\]]*\]'::vector/g, "<the question's vector>")}`).join("\n");
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "url-env": { type: "string", default: "DATABASE_URL" } } });
  const ownerUrl = process.env[values["url-env"]];
  const connectorUrl = values["url-env"] === "DATABASE_URL" ? process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE : undefined;
  if (!ownerUrl) throw new Error(`Set ${values["url-env"]} in .env first.`);

  if (connectorUrl) console.log(`1. As the connector (stockroom_app), the way search_sales_policy runs:\n${await plan(connectorUrl, [])}\n`);
  console.log(`2. The same search as the owner, sequential scans off for this transaction:\n${await plan(ownerUrl, ["SET LOCAL enable_seqscan = off"])}\n`);
  console.log(`3. Every company's passages at once, as the owner, sequential scans off (the HNSW index path):\n${await plan(ownerUrl, ["SET LOCAL enable_seqscan = off"], ALL_COMPANIES)}\n`);

  const client = new Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    const { rows } = await client.query<{ passages: number; text_bytes: number; vector_bytes: number; table_bytes: string; index_bytes: string }>(`
      SELECT count(*)::int AS passages,
             round(avg(pg_column_size(content)))::int AS text_bytes,
             round(avg(pg_column_size(embedding)))::int AS vector_bytes,
             pg_size_pretty(pg_total_relation_size('policy_passages')) AS table_bytes,
             pg_size_pretty(coalesce(pg_relation_size(to_regclass('policy_passages_embedding_idx')), 0)) AS index_bytes
        FROM policy_passages`);
    const r = rows[0]!;
    console.log(
      `4. Storage: ${r.passages} passages in this database; on average ${r.text_bytes} bytes of text and ${r.vector_bytes} bytes of embedding each.\n` +
        `   policy_passages with its indexes: ${r.table_bytes}; the HNSW index alone: ${r.index_bytes}.`,
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message || error.name : error);
  process.exitCode = 1;
});
