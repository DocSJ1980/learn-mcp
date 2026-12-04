-- 0003: second normal form (2NF).
--
-- Rule: the table is in 1NF, and every non-key column depends on the WHOLE key,
-- not on part of it.
--
-- The 1NF key is (org_id, order_id, product_name). Checking each column:
-- - order_date, customer_name, customer_email, customer_city depend on the
--   order alone (org_id, order_id): every line of SO-1000 has the same date and
--   customer. They are repeated once per line.
-- - category depends on the product alone (org_id, product_name): Sugar is
--   Staples on every order. It is repeated once per sale.
-- - unit_price and quantity depend on the whole key: how many of this product,
--   at what price, on this order. They stay with the line.
--
-- Fix: one table per part of the key. Order facts go to orders_2nf, product
-- facts to products_2nf, and the line keeps only what needs the whole key.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_id     text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price > 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id)     REFERENCES staging.orders_2nf   (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- DISTINCT collapses the repeats. If an order's lines disagreed on its date or
-- customer, this would produce two rows for one order and the primary key
-- would stop the migration: the data would need fixing first.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf;

INSERT INTO staging.products_2nf
SELECT DISTINCT org_id, product_name, category
FROM staging.order_lines_1nf;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_id, product_name, unit_price, quantity
FROM staging.order_lines_1nf;
