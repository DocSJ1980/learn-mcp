import type { ClientBase } from "pg";

/**
 * Copies the demo company's sales data into another company, so a newly
 * signed-in account has data to ask about. Used by scripts/seed-org.ts and by
 * the tests; no tool calls it, because the server only reads.
 *
 * The copy matches rows by their natural keys (category name, customer email,
 * product name, order id), so the new company gets its own generated ids and
 * every foreign key stays inside that company. The original flat sheet is
 * copied as well, and so are the demo company's policies with their
 * embeddings (step 8). It is safe to run twice: rows that already exist are skipped.
 */

/** The company that owns the sample data loaded by migration 0004. */
export const DEMO_ORG_ID = "org_demo_stockroom";

/** Better Auth ids are URL-safe; refuse anything else before it reaches SQL. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type SeedResult = {
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
  flatSheetRows: number;
  policyDocuments: number;
  policyPassages: number;
};

/** Sets the company for the rest of this transaction only, exactly as forTenant does (src/db.ts). */
async function setCompany(client: ClientBase, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

/**
 * Row-level security (migration 0007) is forced on every business table, so
 * even the owner sees and writes only the company set for the transaction.
 * One transaction can't see two companies at once, so the copy works in two
 * halves: set the demo company and read its rows into memory (a few hundred
 * rows), then set the new company and insert them from that copy, as JSON
 * passed in one parameter. The new rows' foreign keys are rebuilt from the
 * natural keys inside the new company.
 */
export async function copyDemoData(client: ClientBase, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error("That doesn't look like a company id from Better Auth.");
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself; pick your own company.");

  const read = async (sql: string) => JSON.stringify((await client.query(sql, [DEMO_ORG_ID])).rows);
  const write = async (sql: string, rows: string) => (await client.query(sql, [orgId, rows])).rowCount ?? 0;

  await client.query("BEGIN");
  try {
    // 1. Read, as the demo company.
    await setCompany(client, DEMO_ORG_ID);
    const categories = await read("SELECT name FROM categories WHERE org_id = $1 ORDER BY category_id");
    const customers = await read("SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY customer_id");
    const products = await read(`
      SELECT p.name, c.name AS category, p.list_price, p.sku, p.description,
             p.description_embedding::text AS description_embedding, p.description_embedding_model
      FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 ORDER BY p.product_id`);
    const orders = await read(`
      SELECT o.order_id, cu.email, o.order_date::text AS order_date
      FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1`);
    const items = await read(`
      SELECT i.order_id, p.name AS product, i.quantity, i.unit_price
      FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1`);
    const flat = await read(`
      SELECT row_no, order_id, order_date::text AS order_date, customer_name, customer_email, customer_city,
             product_name, category, unit_price, quantity
      FROM staging.flat_sales WHERE org_id = $1`);
    // The demo company's policies, with their embeddings (step 8), so a new
    // company can search them at once with no call to the model.
    const documents = await read("SELECT document_id, title FROM policy_documents WHERE org_id = $1");
    const passages = await read(`
      SELECT document_id, line, content, embedding::text AS embedding, embedding_model
      FROM policy_passages WHERE org_id = $1`);

    // 2. Write, as the new company. WITH CHECK refuses any row for another company.
    await setCompany(client, orgId);
    const result: SeedResult = {
      categories: await write(`
        INSERT INTO categories (org_id, name)
        SELECT $1, x.name FROM ROWS FROM (jsonb_to_recordset($2::jsonb) AS (name text)) WITH ORDINALITY AS x(name, n)
        ORDER BY x.n
        ON CONFLICT (org_id, name) DO NOTHING`, categories),
      customers: await write(`
        INSERT INTO customers (org_id, name, email, city)
        SELECT $1, x.name, x.email, x.city
        FROM ROWS FROM (jsonb_to_recordset($2::jsonb) AS (name text, email text, city text)) WITH ORDINALITY AS x(name, email, city, n)
        ORDER BY x.n
        ON CONFLICT (org_id, email) DO NOTHING`, customers),
      products: await write(`
        INSERT INTO products (org_id, category_id, name, list_price, sku, description, description_embedding, description_embedding_model)
        SELECT $1, mine.category_id, x.name, x.list_price, x.sku, x.description, x.description_embedding::vector, x.description_embedding_model
        FROM ROWS FROM (jsonb_to_recordset($2::jsonb) AS (name text, category text, list_price numeric, sku text, description text,
             description_embedding text, description_embedding_model text))
             WITH ORDINALITY AS x(name, category, list_price, sku, description, description_embedding, description_embedding_model, n)
        JOIN categories mine ON mine.org_id = $1 AND mine.name = x.category
        ORDER BY x.n
        ON CONFLICT (org_id, name) DO NOTHING`, products),
      orders: await write(`
        INSERT INTO orders (org_id, order_id, customer_id, order_date)
        SELECT $1, x.order_id, mine.customer_id, x.order_date
        FROM jsonb_to_recordset($2::jsonb) AS x(order_id text, email text, order_date date)
        JOIN customers mine ON mine.org_id = $1 AND mine.email = x.email
        ON CONFLICT (org_id, order_id) DO NOTHING`, orders),
      orderItems: await write(`
        INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
        SELECT $1, x.order_id, mine.product_id, x.quantity, x.unit_price
        FROM jsonb_to_recordset($2::jsonb) AS x(order_id text, product text, quantity int, unit_price numeric)
        JOIN products mine ON mine.org_id = $1 AND mine.name = x.product
        ON CONFLICT (org_id, order_id, product_id) DO NOTHING`, items),
      // The original flat sheet too, so describe_schema can show where the data came from.
      flatSheetRows: await write(`
        INSERT INTO staging.flat_sales
          (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity)
        SELECT x.row_no, $1, x.order_id, x.order_date, x.customer_name, x.customer_email, x.customer_city,
               x.product_name, x.category, x.unit_price, x.quantity
        FROM jsonb_to_recordset($2::jsonb) AS x(row_no int, order_id text, order_date date, customer_name text,
             customer_email text, customer_city text, product_name text, category text, unit_price text, quantity text)
        ON CONFLICT (org_id, row_no) DO NOTHING`, flat),
      policyDocuments: await write(`
        INSERT INTO policy_documents (org_id, document_id, title)
        SELECT $1, x.document_id, x.title FROM jsonb_to_recordset($2::jsonb) AS x(document_id text, title text)
        ON CONFLICT (org_id, document_id) DO NOTHING`, documents),
      policyPassages: await write(`
        INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
        SELECT $1, x.document_id, x.line, x.content, x.embedding::vector, x.embedding_model
        FROM jsonb_to_recordset($2::jsonb) AS x(document_id text, line int, content text, embedding text, embedding_model text)
        ON CONFLICT (org_id, document_id, line) DO NOTHING`, passages),
    };
    // A sample playbook (step 10), so a new company's company-playbook skill has something to show.
    await client.query(
      `INSERT INTO company_playbooks (org_id, monthly_revenue_target, monthly_order_target, product_terms, sign_off_steps, updated_by)
       VALUES ($1, 500000, 30, $2::jsonb, $3::jsonb, 'demo_seed')
       ON CONFLICT (org_id) DO NOTHING`,
      [
        orgId,
        JSON.stringify(["Rice and flour are sold on 30-day credit at most.", "No discount above 10% without the sales manager's approval."]),
        JSON.stringify(["Sales manager checks the large orders.", "Owner approves the review before it is shared."]),
      ],
    );
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
