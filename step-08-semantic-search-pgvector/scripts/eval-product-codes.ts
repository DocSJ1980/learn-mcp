// Prompt 7's trial: does search by words help find_products beside search by
// meaning? Runs evals/product-codes.json three ways on the dev branch's demo
// company, as the connector role, and prints "found in the top three" for each:
//
//   meaning  bge-m3 on the product description (what find_products did first)
//   words    Postgres full-text search on the code, name and description
//   hybrid   find_products itself: both lists merged by reciprocal rank fusion,
//            1 / (60 + rank), keeping products close enough by meaning or named in words
//
//   pnpm eval:product-codes
//
// Hybrid search earns its place only if it finds the code questions without
// losing any meaning question (lesson 19.14).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { forTenant } from "../src/db.ts";
import { DEMO_ORG_ID } from "../src/demo-seed.ts";
import { restEmbedder, toVectorLiteral } from "../src/embeddings.ts";
import { findProducts } from "../src/policy-search.ts";
import { MEANING_SQL, WORDS_SQL } from "../src/product-search.ts";

type Q = { id: string; kind: "code" | "meaning"; query: string; expected: string };

const questions = (JSON.parse(await readFile(path.join(import.meta.dirname, "..", "evals", "product-codes.json"), "utf8")) as { questions: Q[] }).questions;
const embedder = restEmbedder(process.env.WORKERS_AI_ACCOUNT_ID ?? "", process.env.WORKERS_AI_API_TOKEN ?? "");
const url = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE!;
const vectors = await embedder.embed(questions.map((q) => q.query));

const ranks: Record<"meaning" | "words" | "hybrid", Record<string, string[]>> = { meaning: {}, words: {}, hybrid: {} };
for (const [i, q] of questions.entries()) {
  const [meaning, words, hybrid] = await forTenant({ databaseUrl: url, orgId: DEMO_ORG_ID }, async (db) => [
    (await db.query<{ name: string }>(MEANING_SQL, [DEMO_ORG_ID, toVectorLiteral(vectors[i]!), embedder.model, 10])).rows.map((r) => r.name),
    (await db.query<{ name: string }>(WORDS_SQL, [DEMO_ORG_ID, q.query, 10])).rows.map((r) => r.name),
    (await findProducts(db, DEMO_ORG_ID, q.query, 3, vectors[i]!, embedder.model)).products.map((p) => p.name),
  ]);
  ranks.meaning[q.id] = meaning!;
  ranks.words[q.id] = words!;
  ranks.hybrid[q.id] = hybrid!;
}

for (const way of ["meaning", "words", "hybrid"] as const) {
  const score = (kind: Q["kind"]) => {
    const mine = questions.filter((q) => q.kind === kind);
    return `${mine.filter((q) => ranks[way][q.id]!.slice(0, 3).includes(q.expected)).length}/${mine.length}`;
  };
  console.log(`${way.padEnd(8)} code questions found in top three ${score("code")}, meaning questions ${score("meaning")}`);
  for (const q of questions) console.log(`    ${q.id} ${q.query.padEnd(40)} -> ${ranks[way][q.id]!.slice(0, 3).join(" | ") || "(nothing)"}`);
}
