import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../src/db";
import { POLICY_LIMITS } from "../src/policies";
import { callToolAs, sendAs, text } from "./helpers";
import { makeTwoCompanies, MARKERS, type TwoCompanies } from "./two-companies";

/**
 * add_policy_document (prompt 6): admins only, one passage per rule, embedded,
 * replacing the company's previous version in one transaction.
 */
let owner: Client;
let co: TwoCompanies;
let adminA: TwoCompanies["a"];

const passages = (orgId: string, documentId: string) =>
  owner
    .query<{ line: number; content: string; model: string }>(
      "SELECT line, content, embedding_model AS model FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
      [orgId, documentId],
    )
    .then((r) => r.rows);

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  await owner.connect();
  co = await makeTwoCompanies(owner);
  adminA = { ...co.a, role: "admin" };
});
afterAll(() => owner.end());

const DELIVERY = "# Delivery\n\n1. Orders placed before noon ship the same day.\n2. Deliveries outside the city cost PKR 1,500 extra.\n   Large orders over 200 units ship free.\n";

describe("an admin adds a document", () => {
  it("splits it into one passage per rule, embeds each, and makes it searchable with citations", async () => {
    const result = await callToolAs(adminA, "add_policy_document", { document_id: "delivery", content: DELIVERY });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ document_id: "delivery", title: "Delivery", version: 1, passages: 2, replaced: false, model: "test-lexicon-v1" });
    expect(await passages(co.a.orgId, "delivery")).toEqual([
      { line: 1, content: "Orders placed before noon ship the same day.", model: "test-lexicon-v1" },
      { line: 2, content: "Deliveries outside the city cost PKR 1,500 extra. Large orders over 200 units ship free.", model: "test-lexicon-v1" },
    ]);
    const found = await callToolAs(co.a, "search_sales_policy", { question: "When does an order placed before noon ship?" });
    expect(found.structuredContent.passages[0]).toMatchObject({ citation: "Delivery, line 1" });
  });

  it("replaces the previous version in one step, so a removed rule can't be cited any more", async () => {
    const result = await callToolAs(adminA, "add_policy_document", {
      document_id: "delivery",
      content: "# Delivery\n\n1. Orders placed before 3 pm ship the same day.\n",
    });
    expect(result.structuredContent).toMatchObject({ version: 2, passages: 1, replaced: true });
    expect(await passages(co.a.orgId, "delivery")).toEqual([{ line: 1, content: "Orders placed before 3 pm ship the same day.", model: "test-lexicon-v1" }]);
    const search = await callToolAs(co.a, "search_sales_policy", { question: "How much extra do deliveries outside the city cost?" });
    expect(JSON.stringify(search.structuredContent)).not.toContain("PKR 1,500");
  });

  it("writes only the admin's own company: B's document of the same name is untouched", async () => {
    const before = await passages(co.b.orgId, "discounts");
    await callToolAs(adminA, "add_policy_document", { document_id: "discounts", content: "# Discounts\n\n1. No discounts this month.\n" });
    expect(await passages(co.a.orgId, "discounts")).toHaveLength(1);
    expect(await passages(co.b.orgId, "discounts")).toEqual(before);
    expect(before[0]!.content).toContain(MARKERS[4]);
  });
});

describe("add_policy_document refuses", () => {
  it("a member, with a clear 403 and nothing written", async () => {
    const result = await callToolAs(co.a, "add_policy_document", { document_id: "member-doc", content: "# X\n\n1. Rule.\n" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/403 Forbidden: only company admins can add or replace policy documents/);
    expect(await passages(co.a.orgId, "member-doc")).toEqual([]);
  });

  it("a document that is too large, saying the limit", async () => {
    const huge = `# Big\n\n1. ${"word ".repeat(POLICY_LIMITS.maxDocumentChars / 5)}`;
    const result = await callToolAs(adminA, "add_policy_document", { document_id: "big", content: huge });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/the limit is 20000\. Split it into smaller documents\. Nothing was saved\./);
  });

  it("too many rules, or a rule too long, saying which", async () => {
    const many = `# Many\n\n${Array.from({ length: POLICY_LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`;
    expect(text(await callToolAs(adminA, "add_policy_document", { document_id: "many", content: many }))).toMatch(/41 rules; the limit is 40/);
    const long = `# Long\n\n1. ${"x".repeat(POLICY_LIMITS.maxRuleChars + 1)}`;
    expect(text(await callToolAs(adminA, "add_policy_document", { document_id: "long", content: long }))).toMatch(/Rule 1 is 1001 characters/);
  });

  it("a document that isn't title-plus-numbered-rules, saying what to fix", async () => {
    const result = await callToolAs(adminA, "add_policy_document", { document_id: "loose", content: "Just some text." });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/neither the title/);
  });

  it("a document id that isn't a short lower-case slug", async () => {
    const result = await callToolAs(adminA, "add_policy_document", { document_id: "../Discounts", content: "# X\n\n1. R.\n" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Input validation error/);
  });
});

describe("add_policy_document's annotations", () => {
  it("say it writes and replaces (destructive), and that a repeat is harmless (idempotent)", async () => {
    const { result } = await sendAs(adminA, "tools/list", {});
    const tool = result!.tools.find((t: { name: string }) => t.name === "add_policy_document");
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});
