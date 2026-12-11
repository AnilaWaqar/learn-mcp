-- The tenant catalog: which tier each company is on, and which database its
-- business data lives in (TENANCY.md).
--
-- It sits in D1, next to Better Auth's "organization" table, on purpose:
--   - The catalog decides WHICH Neon database a company's queries go to, so it
--     can't live inside one of those databases.
--   - It's read in the same query as the membership check, so routing adds no
--     extra round trip to a request.
--
-- A company with no row here is on the shared tier, in the shared database:
-- every new company starts there. A company moves to its own database only for
-- a written reason, by adding a row (see NOTES.md for the command).
--
-- database_binding names the Worker's Hyperdrive binding for that database.
-- A dedicated company must name a dedicated binding, never the shared one.
create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'dedicated')),
  "database_binding" text not null,
  "created_at" text not null default current_timestamp,
  check (
    ("tier" = 'shared' and "database_binding" = 'HYPERDRIVE')
    or ("tier" = 'dedicated' and "database_binding" like 'HYPERDRIVE\_DEDICATED\_%' escape '\')
  )
);
