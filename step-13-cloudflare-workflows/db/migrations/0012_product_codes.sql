-- 0012: product codes (SKUs), for prompt 7's search-by-words trial.
--
-- Codes like 'SR-1011' carry no meaning an embedding can learn, so search by
-- meaning ranks them poorly (lesson 19.14). Search by words (Postgres full-text
-- search) finds them exactly. find_products uses both only if the question set
-- shows it helps (evals/product-codes.json, pnpm eval:product-codes).

ALTER TABLE products
  ADD COLUMN sku text CHECK (sku IS NULL OR sku ~ '^[A-Z]{2,4}-[0-9]{3,6}$'),
  -- A code names one product within a company; two companies may reuse a code.
  ADD CONSTRAINT products_org_sku_key UNIQUE (org_id, sku);

COMMENT ON COLUMN products.sku IS 'The product''s stock code, such as SR-1011, unique within the company.';

-- The sample catalog's codes, for every company that has it (as in 0011, the
-- owner isn't bound by row-level security on Neon, so this reaches every copy).
UPDATE products p
SET sku = c.sku
FROM (VALUES
  ('Basmati Rice 5kg',   'SR-1001'), ('Sugar 1kg',          'SR-1002'), ('Wheat Flour 10kg',   'SR-1003'),
  ('Cooking Oil 1L',     'SR-1004'), ('Desi Ghee 1kg',      'SR-1005'), ('Black Tea 950g',     'SR-1006'),
  ('Mineral Water 1.5L', 'SR-1007'), ('Mango Juice 1L',     'SR-1008'), ('Red Lentils 1kg',    'SR-1009'),
  ('Chickpeas 1kg',      'SR-1010'), ('Laundry Powder 1kg', 'SR-1011'), ('Dishwash Bar',       'SR-1012'),
  ('Saffron 1g',         'SR-1013')
) AS c (name, sku)
WHERE p.name = c.name;
