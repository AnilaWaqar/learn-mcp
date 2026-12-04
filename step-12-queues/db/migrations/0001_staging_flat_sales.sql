-- 0001: the "before" picture. A year of sales exactly as a small business
-- might keep it in one spreadsheet: one row per order line, with the
-- customer's and the product's details copied onto every row.
--
-- It lives in its own schema, `staging`, because it is raw imported data, not
-- the design the server will use. The normalized tables (0002 onwards) are
-- built from it, and the compare_designs tool reads it to show what goes wrong
-- with this shape.
--
-- Everything is TEXT where a spreadsheet export would be messy: unit_price and
-- quantity are text because a few cells hold several values ("4.50, 6.00").

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  -- The spreadsheet's row number. It identifies a row, but says nothing about
  -- the order, customer or product on it: that's the problem this step fixes.
  row_no           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id         text NOT NULL,
  order_date       date NOT NULL,
  customer_name    text NOT NULL,
  customer_email   text NOT NULL,
  customer_city    text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  unit_price       text NOT NULL,
  quantity         text NOT NULL
);

-- 1. A year of ordinary orders, generated with plain arithmetic (no random()),
--    so every database that runs this migration gets exactly the same rows.
WITH customers (c, name, email, city) AS (
  VALUES
    (0,  'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore'),
    (1,  'Omar Farooq',   'omar.farooq@example.com',   'Karachi'),
    (2,  'Sara Malik',    'sara.malik@example.com',    'Lahore'),
    (3,  'Bilal Ahmed',   'bilal.ahmed@example.com',   'Islamabad'),
    (4,  'Hina Raza',     'hina.raza@example.com',     'Karachi'),
    (5,  'James Walker',  'james.walker@example.com',  'London'),
    (6,  'Maria Garcia',  'maria.garcia@example.com',  'Madrid'),
    (7,  'Chen Wei',      'chen.wei@example.com',      'Singapore'),
    (8,  'Fatima Noor',   'fatima.noor@example.com',   'Dubai'),
    (9,  'Lukas Schmidt', 'lukas.schmidt@example.com', 'Berlin'),
    (10, 'Priya Sharma',  'priya.sharma@example.com',  'Toronto'),
    (11, 'Daniel Okafor', 'daniel.okafor@example.com', 'Lagos')
),
products (p, name, category, price) AS (
  VALUES
    (0,  'Notebook A5',         'Office',      4.50),
    (1,  'Gel pen (10-pack)',   'Office',      6.00),
    (2,  'Desk organizer',      'Office',     18.00),
    (3,  'Stapler',             'Office',      9.50),
    (4,  'Wireless mouse',      'Electronics', 24.99),
    (5,  'USB-C cable 1m',      'Electronics',  8.99),
    (6,  'Laptop stand',        'Electronics', 39.00),
    (7,  'Mechanical keyboard', 'Electronics', 79.00),
    (8,  'Webcam HD',           'Electronics', 49.00),
    (9,  'Desk lamp',           'Lighting',    32.00),
    (10, 'LED bulb (2-pack)',   'Lighting',     7.50),
    (11, 'Ergonomic chair',     'Furniture',  249.00),
    (12, 'Monitor arm',         'Furniture',   59.00)
),
-- 160 orders spread across 2025, SO-1001 to SO-1160, each for one customer.
orders AS (
  SELECT n,
         'SO-' || (1000 + n)                    AS order_id,
         DATE '2025-01-02' + ((n - 1) * 362 / 160) AS order_date,
         (n * 7) % 12                           AS c
  FROM generate_series(1, 160) AS n
),
-- 1 to 3 lines per order, each for a different product.
lines AS (
  SELECT o.*, k,
         (o.n * 3 + k * 5) % 13 AS p,
         1 + (o.n + k) % 4      AS qty
  FROM orders AS o
  CROSS JOIN LATERAL generate_series(1, 1 + (o.n * 5) % 3) AS k
)
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT
  l.order_id,
  l.order_date,
  c.name,
  c.email,
  -- Sara moved to Dubai in August, so her orders from then on say Dubai.
  -- PLANTED: whoever kept the sheet copied an old row for her October order
  -- (SO-1122), so it still says Lahore, between orders that say Dubai.
  CASE WHEN c.email = 'sara.malik@example.com'
        AND l.order_date >= DATE '2025-08-01'
        AND l.order_id <> 'SO-1122'
       THEN 'Dubai' ELSE c.city END,
  p.name,
  p.category,
  -- NOT an error: the mouse really got cheaper on 1 July. Each sale must keep
  -- the price it was sold at (the "copy on purpose" in step 05's design).
  to_char(CASE WHEN p.name = 'Wireless mouse' AND l.order_date >= DATE '2025-07-01'
               THEN 22.99 ELSE p.price END, 'FM9999990.00'),
  -- Nobody buys four office chairs at once.
  (CASE WHEN p.category = 'Furniture' THEN 1 ELSE l.qty END)::text
FROM lines AS l
JOIN customers AS c ON c.c = l.c
JOIN products  AS p ON p.p = l.p
ORDER BY l.n, l.k;

-- 2. Rows typed in by hand later in the year, each with a planted problem.
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
VALUES
  -- PLANTED: the same customer (same email) with their name spelled differently.
  ('SO-1161', DATE '2025-03-14', 'Omer Farooq', 'omar.farooq@example.com', 'Karachi',
   'Stapler', 'Office', '9.50', '1'),
  -- PLANTED: the desk lamp filed under the wrong category on one row.
  ('SO-1162', DATE '2025-05-20', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Islamabad',
   'Desk lamp', 'Office', '32.00', '1'),
  -- PLANTED: the only sale ever of the laptop sleeve. Delete this row and the
  -- business forgets the product exists.
  ('SO-1163', DATE '2025-09-09', 'Maria Garcia', 'maria.garcia@example.com', 'Madrid',
   'Laptop sleeve 15in', 'Accessories', '29.00', '1'),
  -- PLANTED: several products squeezed into one cell (breaks first normal form).
  ('SO-1164', DATE '2025-02-11', 'Chen Wei', 'chen.wei@example.com', 'Singapore',
   'Notebook A5, Gel pen (10-pack)', 'Office', '4.50, 6.00', '3, 1'),
  ('SO-1165', DATE '2025-06-03', 'Hina Raza', 'hina.raza@example.com', 'Karachi',
   'Desk lamp, LED bulb (2-pack)', 'Lighting', '32.00, 7.50', '1, 2'),
  ('SO-1166', DATE '2025-10-17', 'James Walker', 'james.walker@example.com', 'London',
   'USB-C cable 1m, Wireless mouse, Laptop stand', 'Electronics', '8.99, 22.99, 39.00', '2, 1, 1'),
  ('SO-1167', DATE '2025-12-05', 'Priya Sharma', 'priya.sharma@example.com', 'Toronto',
   'Stapler, Desk organizer', 'Office', '9.50, 18.00', '1, 1');
