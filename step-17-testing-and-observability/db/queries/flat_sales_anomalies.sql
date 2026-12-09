-- What's wrong with keeping sales in one flat table? Run with:
--   npm run db:query -- db/queries/flat_sales_anomalies.sql
-- Predict each answer before you look. Every demo that changes data runs
-- inside BEGIN ... ROLLBACK, so the table is left exactly as it was.

-- 0. The size of it: rows, orders, customers (by email) and products.
SELECT count(*)                       AS rows,
       count(DISTINCT order_id)       AS orders,
       count(DISTINCT customer_email) AS customers,
       count(DISTINCT product_name)   AS product_names
FROM staging.flat_sales;

-- 0b. The same fact copied over and over: how many rows repeat each
-- customer's city (the busiest three customers).
SELECT customer_email, count(*) AS rows_repeating_their_city
FROM staging.flat_sales
GROUP BY customer_email
ORDER BY rows_repeating_their_city DESC
LIMIT 3;

-- UPDATE ANOMALY, part 1 (already happened). One fact, a customer's city or
-- name, is stored on every one of their rows, so a change must reach all of
-- them. When it doesn't, the table contradicts itself.
SELECT customer_email,
       array_agg(DISTINCT customer_name) AS names,
       array_agg(DISTINCT customer_city) AS cities
FROM staging.flat_sales
GROUP BY customer_email
HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_name) > 1;

-- The same problem for products: one product, two categories.
SELECT product_name, array_agg(DISTINCT product_category) AS categories
FROM staging.flat_sales
GROUP BY product_name
HAVING count(DISTINCT product_category) > 1;

-- UPDATE ANOMALY, part 2 (watch it happen). Ayesha moves to Islamabad, and
-- someone updates only her latest row.
BEGIN;

UPDATE staging.flat_sales
SET customer_city = 'Islamabad'
WHERE row_no = (SELECT max(row_no) FROM staging.flat_sales WHERE customer_email = 'ayesha.khan@example.com');

-- Which city does Ayesha live in now? The table gives two answers.
SELECT customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_email = 'ayesha.khan@example.com'
GROUP BY customer_city;

ROLLBACK;

-- INSERT ANOMALY. The shop starts selling a standing desk. Where does it go?
-- Every row is an order line, so a product can't exist until someone buys it.
-- The only way in is a fake order, and the table refuses the missing fields.
BEGIN;

INSERT INTO staging.flat_sales (product_name, product_category, unit_price)
VALUES ('Standing desk', 'Furniture', '399.00');

ROLLBACK;

-- DELETE ANOMALY. Maria's laptop sleeve order is cancelled, so its row is
-- deleted. Before: the sleeve is in the "catalog" (the distinct products).
BEGIN;

SELECT count(*) AS rows_for_laptop_sleeve
FROM staging.flat_sales
WHERE product_name = 'Laptop sleeve 15in';

DELETE FROM staging.flat_sales WHERE order_id = 'SO-1163';

-- After: the business no longer knows the product exists, or its price and
-- category. Deleting an order deleted a product.
SELECT count(*) AS rows_for_laptop_sleeve
FROM staging.flat_sales
WHERE product_name = 'Laptop sleeve 15in';

ROLLBACK;

-- FIRST NORMAL FORM is broken too. Some cells hold several products.
SELECT order_id, product_name, unit_price, quantity
FROM staging.flat_sales
WHERE product_name LIKE '%,%'
ORDER BY order_id;

-- So even "total revenue" fails: '4.50, 6.00' isn't a number.
SELECT sum(unit_price::numeric * quantity::integer) AS revenue
FROM staging.flat_sales;
