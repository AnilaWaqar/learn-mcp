-- 0019: take out 0018's two SECURITY DEFINER lookups (step 20).
--
-- 0018 let the Stripe webhook ask every tenant database "which company owns
-- this Checkout session or subscription?" through two functions that run as
-- the table owner. The cross-tenant matrix (test/tenant-matrix.test.ts,
-- step 07) refuses any SECURITY DEFINER function: each one is a door that
-- reads past row-level security, and this server keeps none.
--
-- The webhook no longer needs them. The server now puts the company on the
-- Checkout session (client_reference_id) and on its subscription
-- (metadata.org_id), Stripe signs the events that carry it back, and the
-- webhook acts only if that company's own rows, read under row-level
-- security, already hold the session or subscription (src/billing-webhook.ts).
--
-- Dropped here, not edited out of 0018, because 0018 was already applied to
-- step 20's branches and an applied migration never changes (its checksum is
-- checked). No released version used them.

DROP FUNCTION public.billing_org_for_checkout(text);
DROP FUNCTION public.billing_org_for_subscription(text);

-- The owner's read-all policies existed only for those two functions.
DROP POLICY billing_lookup ON public.billing_checkouts;
DROP POLICY billing_lookup ON public.company_plans;
