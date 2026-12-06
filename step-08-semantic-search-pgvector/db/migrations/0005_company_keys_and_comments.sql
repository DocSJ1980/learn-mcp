-- 0005: put the company in the flat sheet's key, and describe every table.
--
-- 0001 keyed staging.flat_sales by row_no alone, so the sheet could only ever
-- belong to one company. compare_designs runs a question against the sheet for
-- the signed-in user's company, and the seed script copies the sheet into that
-- company, so its key needs org_id like every other table (book lesson 19.7).
-- The fix is a new migration, not an edit to 0001, because 0001 has already run.

ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_no);

-- Comments are stored in the database and returned by describe_schema, so the
-- model can explain each table in plain words.
COMMENT ON TABLE categories  IS 'Product categories, such as Staples or Beverages. One row per category, per company.';
COMMENT ON TABLE customers   IS 'The shops a company sells to. One row per customer (unique email), with their current city.';
COMMENT ON TABLE products    IS 'The catalog. One row per product, with its category and today''s list price.';
COMMENT ON TABLE orders      IS 'One row per order: which customer, on which date.';
COMMENT ON TABLE order_items IS 'One row per product on an order: quantity, and unit_price as charged on that sale (kept on purpose: it does not change when the list price does).';

COMMENT ON TABLE staging.flat_sales      IS 'The original spreadsheet as imported: one row per order line, customer and product details repeated on every row, some cells holding several products. Not normalized; kept to show why normalization matters.';
COMMENT ON TABLE staging.order_lines_1nf IS 'Step 1 of normalization (1NF): one value per cell, one row per product per order.';
COMMENT ON TABLE staging.orders_2nf      IS 'Step 2 (2NF): order facts that depend on the order alone.';
COMMENT ON TABLE staging.products_2nf    IS 'Step 2 (2NF): product facts that depend on the product alone.';
COMMENT ON TABLE staging.order_lines_2nf IS 'Step 2 (2NF): what depends on the whole key (order and product): quantity and price.';
