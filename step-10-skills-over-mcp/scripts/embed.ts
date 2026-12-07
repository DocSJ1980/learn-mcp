// Embeds the sample policies and the product descriptions and loads them into
// every tenant database (book lesson 19.13, field guide F4).
//
//   pnpm embed                                         # dev branches: DATABASE_URL + HYPERDRIVE_<NAME>_DATABASE_URL
//   pnpm embed --url-env STEP10_DATABASE_URL           # production: STEP10_DATABASE_URL + HYPERDRIVE_<NAME>_STEP10_DATABASE_URL
//   pnpm embed --email you@example.com --remote        # also load the policies into your own companies
//   pnpm embed --embedder test                         # the deterministic test embedder: no network, no token
//
// What it does, per tenant database:
// 1. Splits policies/shared/*.md (the shared database) or policies/enterprise/*.md
//    (each dedicated database) into one passage per numbered rule, embeds each
//    rule, and replaces the demo company's documents with them. Demo sign-ups
//    copy the demo company, embeddings included, so they search at once.
// 2. Embeds every product description whose embedding is missing or came from
//    another model, for every company in that database.
//
// The real model is bge-m3 on Workers AI, called through the REST API with
// WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN from the git-ignored .env.
// The token is deliberately not called CLOUDFLARE_API_TOKEN: Wrangler would use
// that for deploys too. Each database is written as its owner, one company per
// transaction with the company set, the same way the seed script works.
// Connection strings and the token are never printed.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { DEMO_ORG_ID } from "../src/demo-seed.ts";
import { type Embedder, restEmbedder, testEmbedder, toVectorLiteral } from "../src/embeddings.ts";
import { passageText, type PolicyDocument, replacePolicyDocument, splitPolicy } from "../src/policies.ts";
import { SHARED_BINDING } from "../src/tenant-databases.ts";
import { companiesFor, databaseFor } from "./companies.ts";
import { tenantDatabases } from "./migrate-all.ts";

const POLICIES_DIR = path.join(import.meta.dirname, "..", "policies");
export type PolicySet = "shared" | "enterprise";

/** Reads and splits one set's documents. The file name (without .md) is the document id. */
export async function readSet(set: PolicySet): Promise<PolicyDocument[]> {
  const dir = path.join(POLICIES_DIR, set);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  return Promise.all(files.map(async (f) => splitPolicy(f.slice(0, -3), await readFile(path.join(dir, f), "utf8"))));
}

/** Embeds texts, each distinct text once per run, so the same rule in two databases costs one call. */
export function cachedEmbedder(embedder: Embedder): Embedder & { texts: number } {
  const cache = new Map<string, number[]>();
  const wrapped = {
    model: embedder.model,
    texts: 0,
    async embed(texts: string[]) {
      const missing = [...new Set(texts.filter((t) => !cache.has(t)))];
      if (missing.length) {
        const vectors = await embedder.embed(missing);
        missing.forEach((t, i) => cache.set(t, vectors[i]!));
        wrapped.texts += missing.length;
      }
      return texts.map((t) => cache.get(t)!);
    },
  };
  return wrapped;
}

/** Runs `work` in one transaction with the company set, as forTenant does in the Worker. */
async function asCompany<T>(client: Client, orgId: string, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

export async function loadPolicies(client: Client, orgId: string, docs: PolicyDocument[], embedder: Embedder): Promise<string> {
  const vectors = await Promise.all(docs.map((doc) => embedder.embed(doc.rules.map((r) => passageText(doc, r)))));
  const loaded = await asCompany(client, orgId, () =>
    Promise.all(docs.map((doc, i) => replacePolicyDocument(client, orgId, doc, vectors[i]!, embedder.model))),
  );
  return docs.map((d, i) => `${d.documentId} v${loaded[i]!.version} (${loaded[i]!.passages} rules)`).join(", ");
}

export async function embedProducts(client: Client, embedder: Embedder): Promise<number> {
  // Which companies have products to embed. Listing every company needs a
  // read that row-level security doesn't limit: the owner has BYPASSRLS on
  // Neon (and the local test owner is a superuser). The writes below still
  // run one company at a time with the company set.
  const { rows: orgs } = await client.query<{ org_id: string }>(
    `SELECT DISTINCT org_id FROM products
      WHERE description IS NOT NULL AND description_embedding_model IS DISTINCT FROM $1`,
    [embedder.model],
  );
  let updated = 0;
  for (const { org_id: orgId } of orgs) {
    updated += await asCompany(client, orgId, async () => {
      const { rows } = await client.query<{ product_id: number; description: string }>(
        `SELECT product_id, description FROM products
          WHERE org_id = $1 AND description IS NOT NULL AND description_embedding_model IS DISTINCT FROM $2`,
        [orgId, embedder.model],
      );
      const vectors = await embedder.embed(rows.map((r) => r.description));
      for (const [i, row] of rows.entries()) {
        await client.query(
          `UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4
            WHERE org_id = $1 AND product_id = $2`,
          [orgId, row.product_id, toVectorLiteral(vectors[i]!), embedder.model],
        );
      }
      return rows.length;
    });
  }
  return updated;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "url-env": { type: "string", default: "DATABASE_URL" },
      email: { type: "string" },
      remote: { type: "boolean", default: false },
      embedder: { type: "string", default: "workers-ai" },
    },
  });
  const base =
    values.embedder === "test"
      ? testEmbedder()
      : values.embedder === "workers-ai"
        ? restEmbedder(process.env.WORKERS_AI_ACCOUNT_ID ?? "", process.env.WORKERS_AI_API_TOKEN ?? "")
        : null;
  if (!base) throw new Error('--embedder must be "workers-ai" or "test".');
  const embedder = cachedEmbedder(base);

  const sets: Record<PolicySet, PolicyDocument[]> = { shared: await readSet("shared"), enterprise: await readSet("enterprise") };
  const databases = await tenantDatabases(values["url-env"]);
  const missing = databases.filter((d) => !process.env[d.urlEnv]).map((d) => d.urlEnv);
  if (missing.length) throw new Error(`Set these in .env first (owner connection strings): ${missing.join(", ")}`);

  // Extra companies (--email): each gets the set of the tier it is on.
  const extra = values.email ? companiesFor(values.email, values.remote) : [];
  const extraByUrl = new Map<string, { id: string; name: string }[]>();
  for (const company of extra) {
    const { url } = await databaseFor(company.id, values["url-env"]);
    extraByUrl.set(url, [...(extraByUrl.get(url) ?? []), company]);
  }

  console.log(`Embedding with ${embedder.model}.`);
  for (const { binding, urlEnv } of databases) {
    const url = process.env[urlEnv]!;
    const set: PolicySet = binding === SHARED_BINDING ? "shared" : "enterprise";
    const client = new Client({ connectionString: url });
    client.on("error", (error: Error) => console.error(`Connection error: ${error.message}`));
    await client.connect();
    try {
      const targets = [{ id: DEMO_ORG_ID, name: "demo template" }, ...(extraByUrl.get(url) ?? [])];
      for (const company of targets) {
        console.log(`${binding} (${urlEnv}) ${company.name}: policies/${set}: ${await loadPolicies(client, company.id, sets[set], embedder)}`);
      }
      console.log(`${binding} (${urlEnv}): ${await embedProducts(client, embedder)} product descriptions embedded`);
    } finally {
      await client.end();
    }
  }
  console.log(`Done. ${embedder.texts} distinct texts sent to ${embedder.model}.`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message || error.name : error);
    process.exitCode = 1;
  });
}
