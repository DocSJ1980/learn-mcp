-- 0004: third normal form (3NF), and the tables the server uses.
--
-- Rule: the table is in 2NF, and no non-key column depends on another non-key
-- column. Every fact depends on the key, the whole key, and nothing but the key.
--
-- What still breaks it after 0003:
-- - staging.orders_2nf: customer_name and customer_city depend on
--   customer_email, which is not the key (order_id is). Al-Noor Mart's name and
--   city are copied onto each of its 55 orders, so its city can still disagree
--   between orders. That is the update anomaly from 0001, still alive.
-- - staging.products_2nf: category is a name typed once per product. A category
--   is a thing of its own (Beverages exists even before it has a product), so it
--   gets its own table and products point at it.
--
-- Fix: customers and categories become tables; orders and products keep only a
-- key that points at them.
--
-- Multi-tenancy (book lesson 19.7): every table starts with org_id, the company
-- from step 4. It is part of every primary key and every foreign key, so a row
-- can only ever point at a row of the SAME company: the database itself refuses
-- an order item that points at another company's order or product.

CREATE TABLE categories (
  org_id      text    NOT NULL,
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  email       text    NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  city        text    NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)              -- one customer per email, per company
);

CREATE TABLE products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (length(trim(name)) > 0),
  list_price  numeric(10,2) NOT NULL CHECK (list_price > 0),  -- today's catalog price
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL,
  order_id    text    NOT NULL CHECK (length(trim(order_id)) > 0),
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL,
  order_id   text          NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A copy on purpose. This repeats the product's price, which 3NF would move to
  -- products. But it is a different fact: the price THIS sale was made at.
  -- Cooking Oil 1L went from 620 to 680 in July 2025; if order items read the
  -- catalog price, every old invoice and last year's revenue would change.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders   (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns, not foreign keys. These make
-- the joins and the per-company date filters fast.
CREATE INDEX orders_customer_idx     ON orders      (org_id, customer_id);
CREATE INDEX orders_date_idx         ON orders      (org_id, order_date);
CREATE INDEX products_category_idx   ON products    (org_id, category_id);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Move the demo company's data in, from the 2NF tables.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf ORDER BY 1, 2;

-- One row per customer. Their city is the one on their most recent order:
-- Al-Noor Mart moved to Islamabad in October, so that is where it is now.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email) org_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_id DESC;

-- The catalog price is the price of the most recent sale.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name,
       (SELECT l.unit_price
        FROM staging.order_lines_2nf l JOIN staging.orders_2nf o USING (org_id, order_id)
        WHERE l.org_id = p.org_id AND l.product_name = p.product_name
        ORDER BY o.order_date DESC, o.order_id DESC
        LIMIT 1)
FROM staging.products_2nf p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.category
ORDER BY p.org_id, p.product_name;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, l.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;
