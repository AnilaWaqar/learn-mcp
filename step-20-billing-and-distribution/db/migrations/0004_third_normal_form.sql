-- 0004: THIRD NORMAL FORM (3NF)
--
-- The rule: the table is in 2NF, and no non-key column depends on ANOTHER
-- non-key column. Every fact depends on the key, the whole key, and nothing
-- but the key.
--
-- What breaks it in staging.orders_2nf (key: order_id):
--   - customer_name and customer_city depend on customer_email, which is not
--     the key. order_id -> customer_email -> customer_city is a TRANSITIVE
--     dependency: the city is a fact about the customer, not the order. That's
--     why Sara's city was copied onto every one of her orders, and why one
--     copy (SO-1122) could go stale.
--
-- The fix: the customer's facts move to a customers table keyed by email, and
-- the order keeps only the email, pointing at it (a foreign key).
--
-- products_2nf (product_name -> product_category) is already in 3NF: the
-- category depends directly on the key. We still give categories their own
-- table, for two reasons 3NF alone doesn't cover:
--   - an insert anomaly: you can't add a category until a product uses it;
--   - a typo guard: a product can only point at a category that exists, so
--     'Lightning' can never sneak in next to 'Lighting'.

CREATE TABLE staging.customers_3nf (
  customer_email text NOT NULL PRIMARY KEY,
  customer_name  text NOT NULL,
  customer_city  text NOT NULL
);

-- Again the key allows one row per customer, so Sara can't live in two cities
-- and Omar can't have two spellings.
-- DECISION: the details on the customer's most recent order win (newest
-- order_date; for orders on the same day, the higher order number). Sara:
-- Dubai (SO-1158). Omar: 'Omar Farooq' (his December orders), not the
-- one-off 'Omer' from March.
INSERT INTO staging.customers_3nf (customer_email, customer_name, customer_city)
SELECT DISTINCT ON (customer_email) customer_email, customer_name, customer_city
FROM staging.orders_2nf
ORDER BY customer_email, order_date DESC, order_id DESC;

CREATE TABLE staging.orders_3nf (
  order_id       text NOT NULL PRIMARY KEY,
  order_date     date NOT NULL,
  customer_email text NOT NULL REFERENCES staging.customers_3nf (customer_email)
);

INSERT INTO staging.orders_3nf (order_id, order_date, customer_email)
SELECT order_id, order_date, customer_email
FROM staging.orders_2nf;

CREATE TABLE staging.categories_3nf (
  category_name text NOT NULL PRIMARY KEY
);

INSERT INTO staging.categories_3nf (category_name)
SELECT DISTINCT product_category FROM staging.products_2nf;

CREATE TABLE staging.products_3nf (
  product_name  text NOT NULL PRIMARY KEY,
  category_name text NOT NULL REFERENCES staging.categories_3nf (category_name)
);

INSERT INTO staging.products_3nf (product_name, category_name)
SELECT product_name, product_category FROM staging.products_2nf;

-- The order lines were already right in 2NF: (order_id, product_name) with
-- the price and quantity of that sale. They now point at the 3NF tables.
CREATE TABLE staging.order_lines_3nf (
  order_id     text          NOT NULL REFERENCES staging.orders_3nf (order_id),
  product_name text          NOT NULL REFERENCES staging.products_3nf (product_name),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, product_name)
);

INSERT INTO staging.order_lines_3nf (order_id, product_name, unit_price, quantity)
SELECT order_id, product_name, unit_price, quantity
FROM staging.order_lines_2nf;
