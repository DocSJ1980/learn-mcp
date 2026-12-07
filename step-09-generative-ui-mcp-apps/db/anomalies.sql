-- The three anomalies of a flat table, shown on staging.flat_sales.
-- Not a migration: run it by hand. Every change runs inside a transaction that
-- is rolled back, so the sheet is unchanged afterwards.

\echo '== 1. Update anomaly: one fact, stored on many rows, changed on only some =='
\echo 'Al-Noor Mart moved. The new city was typed on new rows only, so the sheet now'
\echo 'gives one customer two cities. Which city is right? The table cannot say.'
SELECT customer_name, customer_city, count(*) AS rows, min(order_date) AS first, max(order_date) AS last
FROM staging.flat_sales
WHERE customer_email = 'orders@alnoor-mart.example'
GROUP BY customer_name, customer_city
ORDER BY first;

\echo 'Fixing the city means updating every row that repeats it, and missing none:'
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Islamabad'
WHERE customer_email = 'orders@alnoor-mart.example';
ROLLBACK;

\echo ''
\echo '== 2. Insert anomaly: a new product cannot be recorded until someone buys it =='
\echo 'Stockroom adds Green Tea 500g to its catalog. A row needs an order, a date and'
\echo 'a customer, so the insert fails: there is nowhere to store just the product.'
BEGIN;
INSERT INTO staging.flat_sales (row_no, org_id, product_name, category, unit_price)
VALUES (9999, 'org_demo_stockroom', 'Green Tea 500g', 'Beverages', '780.00');
ROLLBACK;
\echo 'The only way in is a fake order (made-up order id, customer and quantity),'
\echo 'which every revenue total would then count.'

\echo ''
\echo '== 3. Delete anomaly: deleting an order erases facts about other things =='
\echo 'Rawal Organics bought Saffron once. Before the delete:'
SELECT order_id, customer_name, customer_email, product_name, unit_price
FROM staging.flat_sales WHERE order_id = 'SO-1303';
BEGIN;
DELETE FROM staging.flat_sales WHERE order_id = 'SO-1303';  -- the order is cancelled
\echo 'After deleting that one order, the customer and the product are both gone:'
SELECT (SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Rawal Organics') AS rawal_organics_rows,
       (SELECT count(*) FROM staging.flat_sales WHERE product_name  = 'Saffron 1g')     AS saffron_rows;
ROLLBACK;
