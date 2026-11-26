-- 0005: the design the server uses. The 3NF tables from 0004, with three
-- changes that make them ready for a product that serves many companies:
--
-- 1. EVERY ROW BELONGS TO A COMPANY. org_id is the company (the tenant) from
--    step 04's sign-in: the organization a user picked when they connected.
--
-- 2. THE COMPANY IS IN EVERY KEY (book lesson 19.7). A primary key is
--    (org_id, something), and every foreign key includes org_id too. So an
--    order of company A can only point at a customer of company A: the
--    database itself refuses a row that points at another company's row,
--    whatever bug the application has.
--
-- 3. NUMBERS FOR IDS where the name could change. A product, customer or
--    category gets a generated integer id, so renaming a product or fixing a
--    customer's email changes one row, and nothing that points at it. Orders
--    keep their business number (SO-1001), which never changes. Names stay
--    UNIQUE within a company, so there are still no duplicates.
--
-- And constraints that enforce the rules: NOT NULL (a fact must be present),
-- CHECK (it must make sense) and UNIQUE (it must not be repeated).
--
-- THE COPY ON PURPOSE: order_items.unit_price repeats a price that also lives
-- in products.list_price, which 3NF would normally forbid. It's deliberate. The
-- list price is what the product costs TODAY; unit_price is what it cost on
-- the day of the sale. When the mouse dropped from 24.99 to 22.99 in July, the
-- January invoices must still say 24.99. So unit_price isn't a copy of the
-- current price: it's a separate fact, the price agreed in that sale.

CREATE TABLE public.categories (
  org_id      text    NOT NULL,
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (length(trim(name)) > 0),
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  -- org_id is part of the foreign key: a product can't use another company's category.
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.customers (
  org_id      text    NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  email       text    NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  city        text    NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  -- One customer per email within a company. Two companies may share a customer.
  UNIQUE (org_id, email)
);

CREATE TABLE public.orders (
  org_id      text    NOT NULL,
  order_id    text    NOT NULL CHECK (order_id ~ '^SO-[0-9]+$'),
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     text          NOT NULL,
  order_id   text          NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order deletes its lines (they mean nothing without it)...
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  -- ...but never the product: a product that has sold can't be deleted at all.
  -- This is the delete anomaly fixed: cancelling SO-1163 leaves the laptop sleeve.
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns by itself, but not foreign
-- keys. These make joins and "orders by month" fast as the data grows.
CREATE INDEX products_category_idx    ON public.products (org_id, category_id);
CREATE INDEX orders_customer_idx      ON public.orders (org_id, customer_id);
CREATE INDEX orders_date_idx          ON public.orders (org_id, order_date);
CREATE INDEX order_items_product_idx  ON public.order_items (org_id, product_id);

-- THE DEMO COMPANY. The sample data belongs to a company with the id
-- 'org_demo', which no real sign-in can have (Better Auth ids have no
-- underscore). npm run db:seed copies it into your own company.

INSERT INTO public.categories (org_id, name)
SELECT 'org_demo', category_name FROM staging.categories_3nf ORDER BY category_name;

-- The list price is today's price: what the product sold for most recently.
INSERT INTO public.products (org_id, category_id, name, list_price)
SELECT 'org_demo', c.category_id, p.product_name, latest.unit_price
FROM staging.products_3nf AS p
JOIN public.categories AS c ON c.org_id = 'org_demo' AND c.name = p.category_name
JOIN LATERAL (
  SELECT l.unit_price
  FROM staging.order_lines_3nf AS l
  JOIN staging.orders_3nf AS o ON o.order_id = l.order_id
  WHERE l.product_name = p.product_name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT 1
) AS latest ON true
ORDER BY p.product_name;

INSERT INTO public.customers (org_id, name, email, city)
SELECT 'org_demo', customer_name, customer_email, customer_city
FROM staging.customers_3nf
ORDER BY customer_email;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT 'org_demo', o.order_id, c.customer_id, o.order_date
FROM staging.orders_3nf AS o
JOIN public.customers AS c ON c.org_id = 'org_demo' AND c.email = o.customer_email;

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT 'org_demo', l.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_3nf AS l
JOIN public.products AS p ON p.org_id = 'org_demo' AND p.name = l.product_name;
