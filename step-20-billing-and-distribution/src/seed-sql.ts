// The SQL that copies the demo company's sales data into another company.
// Used by scripts/seed.ts (npm run db:seed) and by the tests, never by the
// deployed Worker. Every statement takes two parameters: $1 the target
// company, $2 the demo company. Each one skips rows that already exist, so
// running the copy twice adds nothing.

export const DEMO_ORG = "org_demo";

// Each step maps the demo company's ids to the target company's ids
// through the natural keys (category name, product name, email, order number).
export const SEED_STEPS: readonly (readonly [label: string, sql: string])[] = [
  [
    "categories",
    `INSERT INTO public.categories (org_id, name)
     SELECT $1, name FROM public.categories WHERE org_id = $2
     ON CONFLICT (org_id, name) DO NOTHING`,
  ],
  [
    "products",
    // The description comes along; its embedding doesn't, because npm run
    // embed makes embeddings per company (and records the model it used).
    `INSERT INTO public.products (org_id, category_id, name, list_price, description)
     SELECT $1, tc.category_id, p.name, p.list_price, p.description
     FROM public.products AS p
     JOIN public.categories AS dc ON dc.org_id = p.org_id AND dc.category_id = p.category_id
     JOIN public.categories AS tc ON tc.org_id = $1 AND tc.name = dc.name
     WHERE p.org_id = $2
     ON CONFLICT (org_id, name) DO NOTHING`,
  ],
  [
    "customers",
    `INSERT INTO public.customers (org_id, name, email, city)
     SELECT $1, name, email, city FROM public.customers WHERE org_id = $2
     ON CONFLICT (org_id, email) DO NOTHING`,
  ],
  [
    "orders",
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
     SELECT $1, o.order_id, tc.customer_id, o.order_date
     FROM public.orders AS o
     JOIN public.customers AS dc ON dc.org_id = o.org_id AND dc.customer_id = o.customer_id
     JOIN public.customers AS tc ON tc.org_id = $1 AND tc.email = dc.email
     WHERE o.org_id = $2
     ON CONFLICT (org_id, order_id) DO NOTHING`,
  ],
  [
    "order items",
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, oi.order_id, tp.product_id, oi.quantity, oi.unit_price
     FROM public.order_items AS oi
     JOIN public.products AS dp ON dp.org_id = oi.org_id AND dp.product_id = oi.product_id
     JOIN public.products AS tp ON tp.org_id = $1 AND tp.name = dp.name
     WHERE oi.org_id = $2
     ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
  ],
  [
    "settings",
    `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
     SELECT $1, currency, fiscal_year_start_month, sales_threshold, 'seed'
     FROM public.company_settings
     WHERE org_id = $2
     ON CONFLICT (org_id) DO NOTHING`,
  ],
];
