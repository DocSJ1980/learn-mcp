import { z } from "zod";
import type { Db } from "./db.ts";
import { toVectorLiteral } from "./embeddings.ts";

/**
 * Policy documents: split into one passage per numbered rule, and stored with
 * their embeddings (book lessons 19.13 and 19.15). Used by `pnpm embed` and by
 * the admin tool add_policy_document, so both split and store the same way.
 *
 * A document is Markdown: a first `# Title` line, then numbered rules:
 *
 *     # Discounts
 *
 *     1. A sales rep may give a discount of up to 15% ...
 *     2. A discount above 15% ...
 *
 * The rule's number is its `line`, so the citation "Discounts, line 2" names
 * exactly one rule however the file is wrapped. A rule may run over several
 * lines; the lines are joined. Anything that isn't a heading, a rule or a
 * rule's continuation is refused, so nothing silently goes missing.
 */

/** Limits that keep a document small enough to embed in one call and to cite rule by rule. */
export const POLICY_LIMITS = { maxRules: 40, maxRuleChars: 1000, maxDocumentChars: 20_000 } as const;

export type PolicyRule = { line: number; content: string };
export type PolicyDocument = { documentId: string; title: string; rules: PolicyRule[] };

/** A document that can't be split as written. The message says what to fix. */
export class PolicyFormatError extends Error {
  override name = "PolicyFormatError";
}

/** Splits one Markdown policy into its title and numbered rules. */
export function splitPolicy(documentId: string, markdown: string): PolicyDocument {
  if (markdown.length > POLICY_LIMITS.maxDocumentChars) {
    throw new PolicyFormatError(`The document is ${markdown.length} characters; the limit is ${POLICY_LIMITS.maxDocumentChars}. Split it into smaller documents.`);
  }
  let title = "";
  const rules: PolicyRule[] = [];
  for (const [i, raw] of markdown.split(/\r?\n/).entries()) {
    const text = raw.trim();
    if (!text) continue;
    const heading = /^#\s+(.+)$/.exec(text);
    const rule = /^(\d{1,3})[.)]\s+(.+)$/.exec(text);
    if (heading && !title && rules.length === 0) {
      title = heading[1]!.trim();
    } else if (rule) {
      const line = Number(rule[1]);
      if (line !== rules.length + 1) {
        throw new PolicyFormatError(`Rule ${line} (text line ${i + 1}) is out of order: expected rule ${rules.length + 1}. Number the rules 1, 2, 3, ...`);
      }
      rules.push({ line, content: rule[2]!.trim() });
    } else if (rules.length > 0 && /^\s/.test(raw)) {
      // An indented line continues the rule above it.
      rules[rules.length - 1]!.content += ` ${text}`;
    } else {
      throw new PolicyFormatError(`Text line ${i + 1} is neither the title (# ...) nor a numbered rule (1. ...): "${text.slice(0, 60)}".`);
    }
  }
  if (!title) throw new PolicyFormatError("The document needs a title on its first line, written as: # Title");
  if (rules.length === 0) throw new PolicyFormatError("The document has no numbered rules (1. ..., 2. ...).");
  if (rules.length > POLICY_LIMITS.maxRules) {
    throw new PolicyFormatError(`The document has ${rules.length} rules; the limit is ${POLICY_LIMITS.maxRules}.`);
  }
  const long = rules.find((r) => r.content.length > POLICY_LIMITS.maxRuleChars);
  if (long) throw new PolicyFormatError(`Rule ${long.line} is ${long.content.length} characters; the limit is ${POLICY_LIMITS.maxRuleChars}.`);
  return { documentId, title, rules };
}

/**
 * Replaces one company's version of a document with these rules and vectors,
 * as ONE unit: the caller runs it inside a read-write transaction with the
 * company already set (forTenant, or the embed script's own transaction), so
 * row-level security keeps every row inside that company and a failure leaves
 * the old version untouched. The version goes up by one on each replace.
 */
export async function replacePolicyDocument(
  db: Db,
  orgId: string,
  doc: PolicyDocument,
  vectors: number[][],
  model: string,
): Promise<{ version: number; passages: number }> {
  if (vectors.length !== doc.rules.length) throw new Error("One vector per rule is needed.");
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, document_id)
       DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now()
     RETURNING version`,
    [orgId, doc.documentId, doc.title],
  );
  // The old rules go, so a rule removed from the document can't be cited any more.
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, x.line, x.content, x.embedding::vector, $4
     FROM jsonb_to_recordset($3::jsonb) AS x(line int, content text, embedding text)`,
    [orgId, doc.documentId, JSON.stringify(doc.rules.map((r, i) => ({ ...r, embedding: toVectorLiteral(vectors[i]!) }))), model],
  );
  return { version: rows[0]!.version, passages: doc.rules.length };
}

/** The text that is embedded for a rule: the document's title, then the rule, so "Returns, rule 2" keeps its topic. */
export function passageText(doc: Pick<PolicyDocument, "title">, rule: PolicyRule): string {
  return `${doc.title}: ${rule.content}`;
}

/** add_policy_document's input. The size checks with clear messages are in splitPolicy; this cap only stops a huge payload early. */
export const AddPolicyDocumentInput = z.strictObject({
  document_id: z
    .string()
    .max(63)
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use a short id in lower case, digits and hyphens, such as 'discounts' or 'credit-terms'.")
    .describe("A short id for the document, in lower case with hyphens, e.g. 'discounts'. Using an existing id replaces that document."),
  content: z
    .string()
    .min(1)
    .max(100_000)
    .describe(
      "The whole document in Markdown: a first line '# Title', then one numbered rule per line ('1. ...', '2. ...'). " +
        `At most ${POLICY_LIMITS.maxRules} rules, ${POLICY_LIMITS.maxRuleChars} characters per rule, ${POLICY_LIMITS.maxDocumentChars} characters in all.`,
    ),
});

export const AddedPolicyDocument = z.object({
  document_id: z.string(),
  title: z.string(),
  version: z.number().int(),
  passages: z.number().int(),
  replaced: z.boolean(),
  model: z.string(),
});
export type AddedPolicyDocument = z.infer<typeof AddedPolicyDocument>;

export function addedAsText(r: AddedPolicyDocument): string {
  return (
    `${r.replaced ? "Replaced" : "Added"} "${r.title}" (${r.document_id}), version ${r.version}: ${r.passages} rules, ` +
    `each now searchable with search_sales_policy and cited as '${r.title}, line N'.`
  );
}
