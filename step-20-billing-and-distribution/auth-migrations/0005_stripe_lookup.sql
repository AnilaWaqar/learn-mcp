-- Which company each Stripe Checkout session and subscription belongs to
-- (step 20, BILLING.md). Part of the tenant catalog, beside "tenants".
--
-- Stripe's webhook arrives with no signed-in user. Forced row-level security
-- in Neon rightly hides every company's billing rows from it, and the server
-- keeps no SECURITY DEFINER function to read past that (the step 07 matrix
-- checks). So the webhook's one narrow lookup is here: one exact Stripe id
-- gives one company, nothing else. The server writes the row itself, when it
-- creates the session (and when Stripe confirms its subscription), so the
-- company never comes from the event's metadata or anything a client sent.
--
-- Then the webhook routes to that company's database with the catalog and
-- checks, under row-level security, that the company's own billing rows hold
-- the same session or subscription before changing anything.
create table "stripe_lookup" (
  "stripe_id" text not null primary key check ("stripe_id" like 'cs\_%' escape '\' or "stripe_id" like 'sub\_%' escape '\'),
  "org_id" text not null references "organization" ("id") on delete cascade,
  "created_at" text not null default current_timestamp
);
