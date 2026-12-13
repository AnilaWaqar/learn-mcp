-- Did normalizing keep every sale and fix the anomalies? Run with:
--   npm run db:query -- db/queries/normalized_checks.sql
-- Predict each answer first. Demos that change data are rolled back.

-- 1. How many rows each form has, from the flat sheet to the final tables.
SELECT 'flat_sales' AS stage, count(*) AS rows FROM staging.flat_sales
UNION ALL SELECT '1NF order lines', count(*) FROM staging.order_lines_1nf
UNION ALL SELECT '2NF orders', count(*) FROM staging.orders_2nf
UNION ALL SELECT '2NF products', count(*) FROM staging.products_2nf
UNION ALL SELECT '3NF customers', count(*) FROM staging.customers_3nf
UNION ALL SELECT '3NF categories', count(*) FROM staging.categories_3nf;

-- 2. The demo company's tables.
SELECT (SELECT count(*) FROM public.categories  WHERE org_id = 'org_demo') AS categories,
       (SELECT count(*) FROM public.products    WHERE org_id = 'org_demo') AS products,
       (SELECT count(*) FROM public.customers   WHERE org_id = 'org_demo') AS customers,
       (SELECT count(*) FROM public.orders      WHERE org_id = 'org_demo') AS orders,
       (SELECT count(*) FROM public.order_items WHERE org_id = 'org_demo') AS order_items;

-- 3. Nothing lost: revenue from the 1NF lines equals revenue from the final
-- tables. (The flat sheet couldn't even compute it.)
SELECT (SELECT sum(unit_price * quantity) FROM staging.order_lines_1nf) AS revenue_1nf,
       (SELECT sum(unit_price * quantity) FROM public.order_items WHERE org_id = 'org_demo') AS revenue_final;

-- 4. Each customer now has exactly one name and one city: the decisions.
SELECT name, email, city FROM public.customers
WHERE org_id = 'org_demo' AND email IN ('sara.malik@example.com', 'omar.farooq@example.com')
ORDER BY email;

-- 5. The desk lamp has one category, and the mouse's list price is today's.
SELECT p.name, c.name AS category, p.list_price
FROM public.products AS p
JOIN public.categories AS c USING (org_id, category_id)
WHERE p.org_id = 'org_demo' AND p.name IN ('Desk lamp', 'Wireless mouse');

-- 6. The copy on purpose: each sale kept its own mouse price.
SELECT oi.unit_price, count(*) AS sales, min(o.order_date) AS first_sale, max(o.order_date) AS last_sale
FROM public.order_items AS oi
JOIN public.orders AS o USING (org_id, order_id)
JOIN public.products AS p USING (org_id, product_id)
WHERE oi.org_id = 'org_demo' AND p.name = 'Wireless mouse'
GROUP BY oi.unit_price
ORDER BY first_sale;

-- 7. UPDATE ANOMALY, fixed: Sara's city is stored once, so moving her is one
-- UPDATE of one row, and every order sees it.
BEGIN;

UPDATE public.customers SET city = 'Abu Dhabi'
WHERE org_id = 'org_demo' AND email = 'sara.malik@example.com';

SELECT DISTINCT c.city
FROM public.orders AS o JOIN public.customers AS c USING (org_id, customer_id)
WHERE o.org_id = 'org_demo' AND c.email = 'sara.malik@example.com';

ROLLBACK;

-- 8. INSERT ANOMALY, fixed: a product can exist before anyone buys it.
BEGIN;

INSERT INTO public.products (org_id, category_id, name, list_price)
SELECT 'org_demo', category_id, 'Standing desk', 399.00
FROM public.categories WHERE org_id = 'org_demo' AND name = 'Furniture';

SELECT name, list_price FROM public.products WHERE org_id = 'org_demo' AND name = 'Standing desk';

ROLLBACK;

-- 9. DELETE ANOMALY, fixed: cancelling SO-1163 removes the order and its line,
-- but the laptop sleeve stays in the catalog.
BEGIN;

DELETE FROM public.orders WHERE org_id = 'org_demo' AND order_id = 'SO-1163';

SELECT name, list_price FROM public.products WHERE org_id = 'org_demo' AND name = 'Laptop sleeve 15in';

ROLLBACK;

-- 10. The company is in every key: an order can't point at a customer that
-- belongs to another company. This insert is refused.
BEGIN;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT 'org_someone_else', 'SO-9999', customer_id, DATE '2026-01-01'
FROM public.customers WHERE org_id = 'org_demo' LIMIT 1;

ROLLBACK;

-- 11. And the CHECK constraints refuse nonsense.
BEGIN;

UPDATE public.order_items SET quantity = 0
WHERE org_id = 'org_demo' AND order_id = 'SO-1001';

ROLLBACK;
