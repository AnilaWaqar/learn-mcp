-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: the table is in 1NF, and every non-key column depends on the
-- WHOLE key, not just part of it. (It only matters when the key has more than
-- one column, like our (order_id, product_name).)
--
-- What breaks it in staging.order_lines_1nf:
--   - order_date, customer_name, customer_email and customer_city depend on
--     order_id alone: every line of SO-1001 has the same date and customer.
--     That's a PARTIAL dependency, and it's why the customer repeats per line.
--   - product_category depends on product_name alone: a desk lamp is a desk
--     lamp in every order.
--   - unit_price and quantity depend on the whole key: how many of THIS
--     product in THIS order, and at what price it sold THERE. They stay.
--
-- The fix: give each partial dependency its own table, keyed by the part it
-- depends on.
--   orders_2nf       keyed by order_id      (the order's facts)
--   products_2nf     keyed by product_name  (the product's facts)
--   order_lines_2nf  keyed by both          (the facts about the pair)

CREATE TABLE staging.orders_2nf (
  order_id       text NOT NULL PRIMARY KEY,
  order_date     date NOT NULL,
  customer_email text NOT NULL,
  customer_name  text NOT NULL,
  customer_city  text NOT NULL
);

-- Every order has exactly one date and one customer in the data (checked
-- before writing this), so DISTINCT gives exactly one row per order.
INSERT INTO staging.orders_2nf (order_id, order_date, customer_email, customer_name, customer_city)
SELECT DISTINCT order_id, order_date, customer_email, customer_name, customer_city
FROM staging.order_lines_1nf;

CREATE TABLE staging.products_2nf (
  product_name     text NOT NULL PRIMARY KEY,
  product_category text NOT NULL
);

-- Here 2NF makes the spreadsheet's contradiction impossible to keep: the
-- primary key allows ONE row per product, so the desk lamp can't be both
-- 'Lighting' and 'Office'. Someone has to decide.
-- DECISION: the category used most often wins (desk lamp: 25 rows 'Lighting',
-- 1 row 'Office', so 'Lighting'). Ties go to the alphabetically first name.
INSERT INTO staging.products_2nf (product_name, product_category)
SELECT DISTINCT ON (product_name) product_name, product_category
FROM staging.order_lines_1nf
GROUP BY product_name, product_category
ORDER BY product_name, count(*) DESC, product_category;

CREATE TABLE staging.order_lines_2nf (
  order_id     text          NOT NULL REFERENCES staging.orders_2nf (order_id),
  product_name text          NOT NULL REFERENCES staging.products_2nf (product_name),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, product_name)
);

INSERT INTO staging.order_lines_2nf (order_id, product_name, unit_price, quantity)
SELECT order_id, product_name, unit_price, quantity
FROM staging.order_lines_1nf;
