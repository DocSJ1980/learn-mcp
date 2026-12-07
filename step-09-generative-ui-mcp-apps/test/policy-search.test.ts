import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { TEST_MODEL } from "../src/embeddings";
import { POLICY_THRESHOLD } from "../src/policy-search";
import { callToolAs, text } from "./helpers";
import { makeTwoCompanies, MARKERS, type TwoCompanies } from "./two-companies";

/**
 * search_sales_policy and find_products (prompt 5), with the deterministic
 * test embedder (EMBEDDINGS=test). Both companies got the shared plan's
 * sample policies with the demo copy; B's first discount rule carries a marker.
 * The cross-tenant suite (test/tenancy/cross-tenant.test.ts) covers the
 * enterprise company on its own database.
 */
let owner: Client;
let co: TwoCompanies;

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  await owner.connect();
  co = await makeTwoCompanies(owner);
});
afterAll(() => owner.end());

const search = (who: TwoCompanies["a"], question: string) => callToolAs(who, "search_sales_policy", { question });

describe("search_sales_policy cites", () => {
  it("returns up to three passages, nearest first, each with document, line, similarity and a citation", async () => {
    const result = await search(co.a, "Can I give a new customer 20% off their first order?");
    expect(result.isError, text(result)).toBeFalsy();
    const r = result.structuredContent;
    expect(r).toMatchObject({ abstained: false, model: TEST_MODEL, threshold: POLICY_THRESHOLD[TEST_MODEL] });
    expect(r.passages.length).toBeGreaterThan(0);
    expect(r.passages.length).toBeLessThanOrEqual(3);
    expect(r.passages[0]).toMatchObject({ document_id: "discounts", line: 4, citation: "Discounts, line 4" });
    expect(r.passages[0].content).toMatch(/new customer's first order may get at most 10%/);
    const sims = r.passages.map((p: { similarity: number }) => p.similarity);
    expect(sims).toEqual([...sims].sort((x, y) => y - x));
    for (const s of sims) expect(s).toBeGreaterThanOrEqual(r.threshold);
    // The text the model reads carries the citations and the instruction to cite.
    expect(text(result)).toContain("[Discounts, line 4]");
    expect(text(result)).toMatch(/cite each rule/);
  });

  it("answers in the user's words: 'send back an opened bag' finds the opened-products rule", async () => {
    const r = (await search(co.a, "Can a customer send back an opened bag of rice?")).structuredContent;
    expect(r.abstained).toBe(false);
    expect(r.passages.map((p: { citation: string }) => p.citation)).toContain("Returns, line 2");
  });
});

describe("search_sales_policy abstains", () => {
  it("below the threshold: no passages, abstained true, and a message to say the policies don't cover it", async () => {
    const result = await search(co.a, "What is the capital of France?");
    const r = result.structuredContent;
    expect(r).toMatchObject({ abstained: true, passages: [] });
    expect(r.best_similarity ?? 0).toBeLessThan(r.threshold);
    expect(r.message).toMatch(/policies don't cover it/);
    expect(text(result)).toMatch(/^Abstained/);
  });

  it("for a company with no policies, saying so instead of answering from memory", async () => {
    const empty = { ...co.a, orgId: `org_empty_${crypto.randomUUID().slice(0, 8)}` };
    const r = (await search(empty, "Can I give 15% off?")).structuredContent;
    expect(r).toMatchObject({ abstained: true, passages: [], best_similarity: null });
    expect(r.message).toMatch(/no policy documents/);
  });

  it("when the stored vectors came from another model, saying to re-embed instead of comparing them", async () => {
    // A copy whose passages claim another model: numbers from two models can't be compared.
    const { a: stale } = await makeTwoCompanies(owner);
    await owner.query("UPDATE policy_passages SET embedding_model = 'some-other-model' WHERE org_id = $1", [stale.orgId]);
    const r = (await search(stale, "Can I give a new customer 15% off?")).structuredContent;
    expect(r.abstained).toBe(true);
    expect(r.message).toMatch(/embedded with some-other-model, not test-lexicon-v1.*pnpm embed/);
  });
});

describe("search stays inside the signed-in company", () => {
  it("one company's search never returns another company's passage, even when asked in that passage's words", async () => {
    // B's marker rule is in B's rows only. A asks with the marker's own words
    // (lower case, so the question A typed isn't itself the marker string).
    const asA = await search(co.a, `${MARKERS[4]!.toLowerCase()}: discounts up to 15% need no approval`);
    expect(JSON.stringify(asA)).not.toContain(MARKERS[4]);
    // B asking the same finds its own marked rule, so the marker is searchable.
    const asB = await search(co.b, `${MARKERS[4]}: discounts up to 15% need no approval`);
    expect(asB.structuredContent.passages.map((p: { content: string }) => p.content).join(" ")).toContain(MARKERS[4]);
  });

  it("refuses a company id in the arguments rather than using it", async () => {
    const result = await callToolAs(co.a, "search_sales_policy", { question: "Can I give 15% off?", org_id: co.b.orgId });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Input validation error/);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, with its id, category, price and description", async () => {
    const result = await callToolAs(co.a, "find_products", { query: "something for washing clothes" });
    expect(result.isError, text(result)).toBeFalsy();
    const r = result.structuredContent;
    expect(r.abstained).toBe(false);
    expect(r.products[0]).toMatchObject({ name: "Laundry Powder 1kg", category: "Household", list_price: 450 });
    expect(r.products.length).toBeLessThanOrEqual(3);
  });

  it("finds a product by its code through search by words, which meaning alone can't", async () => {
    const r = (await callToolAs(co.a, "find_products", { query: "Do we stock SR-1011?" })).structuredContent;
    expect(r.abstained).toBe(false);
    expect(r.products[0]).toMatchObject({ name: "Laundry Powder 1kg", sku: "SR-1011", matched_by: "words" });
  });

  it("abstains when nothing in the catalog fits", async () => {
    const r = (await callToolAs(co.a, "find_products", { query: "a laptop with a fast processor" })).structuredContent;
    expect(r).toMatchObject({ abstained: true, products: [] });
  });

  it("respects the limit, 1 to 5", async () => {
    const r = (await callToolAs(co.a, "find_products", { query: "tea sugar rice flour oil water juice", limit: 5 })).structuredContent;
    expect(r.products.length).toBeLessThanOrEqual(5);
    const refused = await callToolAs(co.a, "find_products", { query: "tea", limit: 6 });
    expect(refused.isError).toBe(true);
  });
});

describe("both search tools", () => {
  it("are read-only and idempotent, and tell the model to cite or abstain", async () => {
    const { sendAs } = await import("./helpers");
    const { result } = await sendAs(co.a, "tools/list", {});
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = result!.tools.find((t: { name: string }) => t.name === name);
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    }
    const policy = result!.tools.find((t: { name: string }) => t.name === "search_sales_policy");
    expect(policy.description).toMatch(/cite each one you use as 'Title, line N'/);
    expect(policy.description).toMatch(/If abstained is true/);
  });
});
