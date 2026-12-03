-- 0006: plain-English comments on the sales tables and their columns.
--
-- Postgres stores a COMMENT with the table itself, so the explanation can't
-- drift away from the schema it describes. The describe_schema tool reads
-- these comments (with the columns and keys) straight from Postgres's own
-- catalog, and hands them to the model.

COMMENT ON TABLE public.categories IS
  'Product categories, such as Office or Lighting. One row per category per company.';
COMMENT ON COLUMN public.categories.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.categories.category_id IS 'Generated number identifying the category within its company.';
COMMENT ON COLUMN public.categories.name IS 'The category name, unique within the company.';

COMMENT ON TABLE public.products IS
  'What the company sells. Each product is in exactly one category.';
COMMENT ON COLUMN public.products.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.products.product_id IS 'Generated number identifying the product within its company.';
COMMENT ON COLUMN public.products.category_id IS 'The product''s category (a foreign key to categories).';
COMMENT ON COLUMN public.products.name IS 'The product name, unique within the company.';
COMMENT ON COLUMN public.products.list_price IS
  'What the product costs today. Past sales keep their own price in order_items.unit_price.';

COMMENT ON TABLE public.customers IS
  'The people who buy. One row per customer; their city and name are stored only here.';
COMMENT ON COLUMN public.customers.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.customers.customer_id IS 'Generated number identifying the customer within its company.';
COMMENT ON COLUMN public.customers.name IS 'The customer''s name.';
COMMENT ON COLUMN public.customers.email IS 'The customer''s email, unique within the company.';
COMMENT ON COLUMN public.customers.city IS 'Where the customer lives now.';

COMMENT ON TABLE public.orders IS
  'One row per order: who bought and when. The products bought are in order_items.';
COMMENT ON COLUMN public.orders.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.orders.order_id IS 'The business order number, such as SO-1001.';
COMMENT ON COLUMN public.orders.customer_id IS 'Who placed the order (a foreign key to customers).';
COMMENT ON COLUMN public.orders.order_date IS 'The day the order was placed.';

COMMENT ON TABLE public.order_items IS
  'The lines of each order: which product, how many, and at what price. Joins orders and products (many-to-many).';
COMMENT ON COLUMN public.order_items.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.order_items.order_id IS 'The order this line belongs to (a foreign key to orders).';
COMMENT ON COLUMN public.order_items.product_id IS 'The product sold (a foreign key to products).';
COMMENT ON COLUMN public.order_items.quantity IS 'How many were sold on this line; always more than 0.';
COMMENT ON COLUMN public.order_items.unit_price IS
  'The price per unit on the day of the sale. Kept on purpose even though products has list_price: a later price change must not rewrite past sales.';
