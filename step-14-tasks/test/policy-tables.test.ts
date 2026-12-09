import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, forTenant } from "../src/db";
import { makeTwoCompanies, type TwoCompanies } from "./two-companies";

/**
 * Migration 0011: the policy tables and the product descriptions. Run as the
 * connector, the way the Worker connects, with the company set by forTenant.
 */
let owner: Client;
let co: TwoCompanies;
const connector = () => env.HYPERDRIVE.connectionString;
const vector = (n: number) => `[${Array.from({ length: n }, () => 0.01).join(",")}]`;

/** Runs a statement as company A and returns the Postgres error code, or undefined if it worked. */
async function codeAsA(sql: string, params: unknown[]): Promise<string | undefined> {
  try {
    await forTenant({ databaseUrl: connector(), orgId: co.a.orgId }, (db) => db.query(sql, params), { readOnly: false });
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

beforeAll(async () => {
  owner = createClient(env.TEST_OWNER_DATABASE_URL);
  await owner.connect();
  co = await makeTwoCompanies(owner);
});
afterAll(() => owner.end());

describe("policy passages", () => {
  it("pgvector is installed", async () => {
    const { rows } = await owner.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
    expect(rows).toHaveLength(1);
  });

  it("store a 1,024-number embedding", async () => {
    const code = await codeAsA(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, 'discounts', 99, 'Rule ninety-nine.', $2::vector, 'test')`,
      [co.a.orgId, vector(1024)],
    );
    expect(code).toBeUndefined();
  });

  it("refuse an embedding with other dimensions (a model mismatch fails loudly)", async () => {
    const code = await codeAsA(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, 'discounts', 98, 'Rule ninety-eight.', $2::vector, 'test')`,
      [co.a.orgId, vector(768)],
    );
    expect(code).toBe("22000"); // data_exception: expected 1024 dimensions, not 768
  });

  it("can't belong to another company's document (the company is in the foreign key)", async () => {
    // A writes a passage for its own org_id but a document only B has: there is
    // no (A, 'b-only') document, so the foreign key refuses it.
    await owner.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'b-only', 'B only')", [co.b.orgId]);
    const code = await codeAsA(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, 'b-only', 1, 'Rule.', $2::vector, 'test')`,
      [co.a.orgId, vector(1024)],
    );
    expect(code).toBe("23503"); // foreign_key_violation
  });

  it("can't be written for another company (WITH CHECK)", async () => {
    const code = await codeAsA(
      `INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'credit', 'Credit terms')`,
      [co.b.orgId],
    );
    expect(code).toBe("42501"); // insufficient_privilege: new row violates row-level security policy
  });
});

describe("product descriptions", () => {
  it("every sample product has one plain sentence and an embedding with its model, copied from the demo company", async () => {
    const { rows } = await owner.query<{ missing: number; mismatched: number }>(
      `SELECT count(*) FILTER (WHERE description IS NULL)::int AS missing,
              count(*) FILTER (WHERE description_embedding IS NULL OR description_embedding_model <> 'test-lexicon-v1')::int AS mismatched
         FROM products WHERE org_id = $1`,
      [co.a.orgId],
    );
    expect(rows[0]).toEqual({ missing: 0, mismatched: 0 });
  });
});
