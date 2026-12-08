import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import questionSet from "../evals/retrieval.json";
import baselines from "../evals/retrieval-baseline.json";
import productCodes from "../evals/product-codes.json";
import { findProducts } from "../src/policy-search";
import { forTenant } from "../src/db";
import { DEMO_ORG_ID } from "../src/demo-seed";
import { TEST_MODEL, testEmbedder } from "../src/embeddings";
import { nearestPassages, POLICY_THRESHOLD } from "../src/policy-search";
import { type Ranked, RetrievalQuestionSet, reportAsText, scoreSet } from "../src/retrieval-eval";

/**
 * The retrieval question set in CI (book lesson 19.16), with the deterministic
 * test embedder: the same twelve questions as `pnpm eval:retrieval`, searched
 * the way search_sales_policy searches, as the connector, in the demo templates
 * that test/global-setup.ts loaded (shared plan in the shared database,
 * enterprise plan in the dedicated one). The build fails if "found in the top
 * three" or "abstained when it should" drops below evals/retrieval-baseline.json.
 *
 * The test embedder only matches words (and a short synonym list), so this
 * guards the wiring: splitting, citations, company scoping, the threshold and
 * the scoring. The real model's numbers come from `pnpm eval:retrieval` and are
 * recorded in NOTES.md.
 */
const set = RetrievalQuestionSet.parse(questionSet);
const baseline = (baselines as Record<string, { foundInTopThree: number; abstainedWhenItShould: number }>)[TEST_MODEL]!;
const urls = { shared: env.HYPERDRIVE.connectionString, enterprise: env.HYPERDRIVE_RETAILER.connectionString };

describe("the retrieval question set", () => {
  it("has twelve questions, six per company: five answerable and one off-topic each", () => {
    expect(set.questions).toHaveLength(12);
    for (const company of ["shared", "enterprise"] as const) {
      const mine = set.questions.filter((q) => q.company === company);
      expect(mine).toHaveLength(6);
      expect(mine.filter((q) => q.expected === "abstain")).toHaveLength(1);
    }
  });

  it("doesn't drop below the baseline with the test embedder", async () => {
    const embedder = testEmbedder();
    const vectors = await embedder.embed(set.questions.map((q) => q.question));
    const ranked = new Map<string, Ranked>();
    for (const [i, q] of set.questions.entries()) {
      ranked.set(q.id, await forTenant({ databaseUrl: urls[q.company], orgId: DEMO_ORG_ID }, (db) => nearestPassages(db, DEMO_ORG_ID, vectors[i]!, embedder.model)));
    }
    const report = scoreSet(set.questions, ranked, POLICY_THRESHOLD[TEST_MODEL]!);
    console.log(reportAsText(report));
    expect(report.foundInTopThree.passed, reportAsText(report)).toBeGreaterThanOrEqual(baseline.foundInTopThree);
    expect(report.abstainedWhenItShould.passed, reportAsText(report)).toBeGreaterThanOrEqual(baseline.abstainedWhenItShould);
  });
});

describe("the product-code trial (evals/product-codes.json)", () => {
  it("find_products' hybrid search finds every product, by code and by described need", async () => {
    const embedder = testEmbedder();
    const misses: string[] = [];
    for (const q of productCodes.questions) {
      const [vector] = await embedder.embed([q.query]);
      const r = await forTenant({ databaseUrl: urls.shared, orgId: DEMO_ORG_ID }, (db) => findProducts(db, DEMO_ORG_ID, q.query, 3, vector!, embedder.model));
      if (!r.products.slice(0, 3).some((p) => p.name === q.expected)) misses.push(`${q.id} ${q.query} -> ${r.products.map((p) => p.name).join(", ") || "abstained"}`);
    }
    expect(misses).toEqual([]);
  });
});
