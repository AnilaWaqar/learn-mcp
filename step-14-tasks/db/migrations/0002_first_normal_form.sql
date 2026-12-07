-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales:
--   - product_name, unit_price and quantity hold LISTS in four rows
--     ('Notebook A5, Gel pen (10-pack)' with prices '4.50, 6.00'), a repeating
--     group squeezed into one cell. You can't sum, sort or join on a list.
--   - unit_price and quantity are text, so they aren't really numbers.
--
-- The fix: one row per product per order, with real types. Each list cell is
-- split, and the nth product goes with the nth price and the nth quantity.
--
-- The new table needs a key that identifies one row. order_id alone repeats
-- (an order has several lines), and so does product_name (a product sells
-- many times). Together they're unique: no order lists the same product
-- twice. So the key is the pair (order_id, product_name), a COMPOSITE key.

CREATE TABLE staging.order_lines_1nf (
  order_id         text          NOT NULL,
  product_name     text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, product_name)
);

INSERT INTO staging.order_lines_1nf
  (order_id, product_name, order_date, customer_name, customer_email, customer_city,
   product_category, unit_price, quantity)
SELECT
  f.order_id,
  trim(item.name),
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  f.product_category,
  trim(item.price)::numeric(10,2),
  trim(item.qty)::integer
FROM staging.flat_sales AS f
-- unnest() with three arrays walks them side by side: the nth name, the nth
-- price and the nth quantity become one row. A cell with no comma becomes a
-- one-element array, so ordinary rows pass through unchanged.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.quantity, ',')
) AS item (name, price, qty);
