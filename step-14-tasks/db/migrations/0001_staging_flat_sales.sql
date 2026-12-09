-- 0001: the flat sales spreadsheet, loaded as it arrived.
--
-- Stockroom's demo customer kept a year of sales (calendar 2025) in one sheet:
-- one row per order line, with the customer's name, email and city and the
-- product's name, category and price typed again on every row. This table
-- copies that sheet exactly, mistakes included, so the next migrations can
-- normalize it one form at a time (1NF, 2NF, 3NF).
--
-- It lives in its own "staging" schema: raw input, never queried by the tools
-- as the source of truth. Prices and quantities are text, as a CSV import
-- leaves them, because a few cells hold several values ("2, 5").
--
-- The data is generated with fixed arithmetic, not random(), so every branch
-- and every test database gets exactly the same rows.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_no         integer PRIMARY KEY,        -- the spreadsheet's row number
  org_id         text    NOT NULL,           -- the company the sheet was imported for
  order_id       text    NOT NULL,           -- repeats on every line of the same order
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  product_name   text    NOT NULL,           -- a few cells list several products
  category       text    NOT NULL,
  unit_price     text    NOT NULL,           -- PKR, as typed
  quantity       text    NOT NULL
);

-- org_id: every business row belongs to a company. This sheet belongs to
-- Stockroom's demo company, whose fixed id never matches a real Better Auth
-- organization id. A later seed script copies the demo data into your company.

WITH customers (n, name, email, city) AS (
  VALUES
    (0,  'Al-Noor Mart',         'orders@alnoor-mart.example',      'Rawalpindi'),
    (1,  'Karachi Foods',        'buying@karachi-foods.example',    'Karachi'),
    (2,  'Lahore Fresh Store',   'ali@lahore-fresh.example',        'Lahore'),
    (3,  'Peshawar Traders',     'accounts@peshawar-traders.example','Peshawar'),
    (4,  'Multan Grocers',       'info@multan-grocers.example',     'Multan'),
    (5,  'Quetta Wholesale',     'sales@quetta-wholesale.example',  'Quetta'),
    (6,  'Faisal Superstore',    'owner@faisal-superstore.example', 'Faisalabad'),
    (7,  'Sialkot Corner Shop',  'shop@sialkot-corner.example',     'Sialkot'),
    (8,  'Hyderabad Bazaar',     'orders@hyd-bazaar.example',       'Hyderabad'),
    (9,  'Gujranwala Mart',      'buy@gujranwala-mart.example',     'Gujranwala'),
    (10, 'Islamabad Daily Needs','team@isb-dailyneeds.example',     'Islamabad')
),
products (n, name, category, price) AS (
  VALUES
    (0,  'Basmati Rice 5kg',       'Staples',        '1850.00'),
    (1,  'Sugar 1kg',              'Staples',        '160.00'),
    (2,  'Wheat Flour 10kg',       'Staples',        '1450.00'),
    (3,  'Cooking Oil 1L',         'Cooking Oil',    '620.00'),
    (4,  'Desi Ghee 1kg',          'Cooking Oil',    '2100.00'),
    (5,  'Black Tea 950g',         'Beverages',      '1150.00'),
    (6,  'Mineral Water 1.5L',     'Beverages',      '90.00'),
    (7,  'Mango Juice 1L',         'Beverages',      '320.00'),
    (8,  'Red Lentils 1kg',        'Pulses',         '380.00'),
    (9,  'Chickpeas 1kg',          'Pulses',         '340.00'),
    (10, 'Laundry Powder 1kg',     'Household',      '450.00'),
    (11, 'Dishwash Bar',           'Household',      '85.00')
),
orders AS (
  -- 300 orders through 2025, about six a week, each from one customer.
  SELECT i,
         'SO-' || (1000 + i)                         AS order_id,
         DATE '2025-01-01' + (i * 364 / 299)          AS order_date,
         (i * 7) % 11                                 AS customer_n,
         1 + (i % 3)                                  AS lines   -- 1 to 3 lines per order
  FROM generate_series(0, 299) AS i
),
lines AS (
  SELECT o.*, k,
         (o.i * 5 + k * 3) % 12                       AS product_n,
         1 + (o.i * 13 + k * 7) % 24                  AS qty
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, o.lines) AS k
)
INSERT INTO staging.flat_sales
  (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT row_number() OVER (ORDER BY l.i, l.k),
       'org_demo_stockroom',
       l.order_id, l.order_date,
       c.name, c.email,
       -- Al-Noor Mart moved to Islamabad in October, and whoever kept the sheet
       -- typed the new city on new rows only: the old rows still say Rawalpindi.
       CASE WHEN c.n = 0 AND l.order_date >= DATE '2025-10-01' THEN 'Islamabad' ELSE c.city END,
       p.name, p.category,
       -- Cooking oil went up from July. That price change is real, and each
       -- sale must keep the price it was sold at.
       CASE WHEN p.n = 3 AND l.order_date >= DATE '2025-07-01' THEN '680.00' ELSE p.price END,
       l.qty::text
FROM lines l
JOIN customers c ON c.n = l.customer_n
JOIN products  p ON p.n = l.product_n;

-- Hand-typed rows, appended after the generated ones.
INSERT INTO staging.flat_sales
  (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT (SELECT max(row_no) FROM staging.flat_sales) + n, 'org_demo_stockroom', order_id, order_date,
       customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
FROM (VALUES
  -- Several products squeezed into one cell (breaks 1NF): the sheet's author
  -- saved time by listing a small order on one row.
  (1, 'SO-1300', DATE '2025-12-05', 'Karachi Foods', 'buying@karachi-foods.example', 'Karachi',
      'Sugar 1kg, Red Lentils 1kg', 'Staples, Pulses', '160.00, 380.00', '10, 6'),
  (2, 'SO-1301', DATE '2025-12-09', 'Multan Grocers', 'info@multan-grocers.example', 'Multan',
      'Black Tea 950g, Sugar 1kg, Dishwash Bar', 'Beverages, Staples, Household', '1150.00, 160.00, 85.00', '2, 5, 12'),
  (3, 'SO-1302', DATE '2025-12-15', 'Lahore Fresh Store', 'ali@lahore-fresh.example', 'Lahore',
      'Mineral Water 1.5L, Mango Juice 1L', 'Beverages, Beverages', '90.00, 320.00', '24, 6'),
  -- One customer, one product: Rawal Organics bought Saffron once. These are the
  -- only rows that say either exists (see the delete anomaly).
  (4, 'SO-1303', DATE '2025-12-20', 'Rawal Organics', 'hello@rawal-organics.example', 'Rawalpindi',
      'Saffron 1g', 'Spices', '950.00', '3')
) AS t (n, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, category, unit_price, quantity);
