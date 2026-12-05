-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, category, unit_price and
-- quantity. Three rows (SO-1300, SO-1301, SO-1302) list several products in one
-- cell, such as 'Sugar 1kg, Red Lentils 1kg' with quantities '10, 6'. You can't
-- total those quantities or find every sale of Sugar without splitting text.
--
-- Fix: one row per product per order, with typed columns. The four lists are
-- split together, so the first name goes with the first price and quantity.
-- The table now has a real key: (org_id, order_id, product_name), because no
-- order lists the same product twice. Nothing else changes yet: customer and
-- product facts still repeat on every row.

CREATE TABLE staging.order_lines_1nf (
  org_id         text          NOT NULL,
  order_id       text          NOT NULL,
  product_name   text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price > 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

INSERT INTO staging.order_lines_1nf
  (org_id, order_id, product_name, order_date, customer_name, customer_email, customer_city,
   category, unit_price, quantity)
SELECT f.org_id, f.order_id, trim(p.name), f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(p.category), trim(p.price)::numeric(10,2), trim(p.qty)::integer
FROM staging.flat_sales f
-- unnest with several arrays zips them: element 1 of each, then element 2, and so on.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.category,     ','),
  string_to_array(f.unit_price,   ','),
  string_to_array(f.quantity,     ',')
) AS p (name, category, price, qty);

-- A list cell with a missing item would leave a NULL in one column; the NOT NULL
-- constraints above would already have stopped this migration if that happened.
