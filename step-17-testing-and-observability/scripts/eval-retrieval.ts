// Runs the retrieval question set (evals/retrieval.json) and reports "found in
// the top three" and "abstained when it should" (book lesson 19.16).
//
//   pnpm eval:retrieval                    # bge-m3 on Workers AI, against the dev branches' demo templates
//   pnpm eval:retrieval --sweep            # the same, at every threshold from 0.30 to 0.70, to tune it
//   pnpm eval:retrieval --embedder test    # the deterministic test embedder (needs test-embedded data)
//
// It searches exactly as search_sales_policy does (nearestPassages in
// src/policy-search.ts), as the connector role stockroom_app on the dev
// branches (the CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_* strings in
// .env), with the company set per transaction. "shared" questions go to the
// shared database's demo template, "enterprise" ones to the dedicated one's.
// It exits with 1 if either number is below evals/retrieval-baseline.json, so
// a change that makes retrieval worse can't pass unnoticed. CI runs the same
// scoring with the test embedder in test/retrieval-eval.test.ts.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DatabaseUnavailableError, forTenant } from "../src/db.ts";
import { DEMO_ORG_ID } from "../src/demo-seed.ts";
import { restEmbedder, testEmbedder } from "../src/embeddings.ts";
import { nearestPassages, POLICY_THRESHOLD } from "../src/policy-search.ts";
import { type Ranked, RetrievalQuestionSet, reportAsText, scoreSet } from "../src/retrieval-eval.ts";

const EVALS = path.join(import.meta.dirname, "..", "evals");

/** Neon can take a few seconds to wake a suspended compute, and a laptop's network drops connections: retry a connect a few times. */
async function retrying<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof DatabaseUnavailableError) || attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { embedder: { type: "string", default: "workers-ai" }, sweep: { type: "boolean", default: false } } });
  const embedder =
    values.embedder === "test" ? testEmbedder() : restEmbedder(process.env.WORKERS_AI_ACCOUNT_ID ?? "", process.env.WORKERS_AI_API_TOKEN ?? "");
  const set = RetrievalQuestionSet.parse(JSON.parse(await readFile(path.join(EVALS, "retrieval.json"), "utf8")));
  const urls = {
    shared: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
    enterprise: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_RETAILER,
  };
  if (!urls.shared || !urls.enterprise) throw new Error("Set the connector strings for both dev databases in .env first.");

  // One embedding call for all twelve questions, then one search each.
  const vectors = await embedder.embed(set.questions.map((q) => q.question));
  const ranked = new Map<string, Ranked>();
  for (const [i, q] of set.questions.entries()) {
    const rows = await retrying(() =>
      forTenant({ databaseUrl: urls[q.company]!, orgId: DEMO_ORG_ID }, (db) => nearestPassages(db, DEMO_ORG_ID, vectors[i]!, embedder.model)),
    );
    ranked.set(q.id, rows);
  }

  if (values.sweep) {
    console.log(`Threshold sweep with ${embedder.model}:`);
    for (let t = 0.3; t <= 0.701; t += 0.05) {
      const r = scoreSet(set.questions, ranked, Math.round(t * 100) / 100);
      console.log(`  ${r.threshold.toFixed(2)}  found ${r.foundInTopThree.passed}/${r.foundInTopThree.total}  abstained ${r.abstainedWhenItShould.passed}/${r.abstainedWhenItShould.total}`);
    }
    const answerable = set.questions.filter((q) => q.expected !== "abstain").map((q) => ranked.get(q.id)![0]!.similarity);
    const offTopic = set.questions.filter((q) => q.expected === "abstain").map((q) => ranked.get(q.id)![0]!.similarity);
    console.log(`  lowest best match on an answerable question: ${Math.min(...answerable).toFixed(3)}; highest on an off-topic one: ${Math.max(...offTopic).toFixed(3)}`);
  }

  const threshold = POLICY_THRESHOLD[embedder.model] ?? 0.5;
  const report = scoreSet(set.questions, ranked, threshold);
  console.log(`${embedder.model}, ${reportAsText(report)}`);

  const baseline = JSON.parse(await readFile(path.join(EVALS, "retrieval-baseline.json"), "utf8"))[embedder.model] as
    | { foundInTopThree: number; abstainedWhenItShould: number }
    | undefined;
  if (baseline) {
    const dropped = report.foundInTopThree.passed < baseline.foundInTopThree || report.abstainedWhenItShould.passed < baseline.abstainedWhenItShould;
    console.log(`baseline: found ${baseline.foundInTopThree}, abstained ${baseline.abstainedWhenItShould}: ${dropped ? "WORSE, failing" : "no drop"}`);
    if (dropped) process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message || error.name : error);
  process.exitCode = 1;
});
