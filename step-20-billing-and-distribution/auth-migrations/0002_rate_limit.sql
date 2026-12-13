-- Rate-limit counters for the auth endpoints (rateLimit.storage = "database"
-- in src/auth-options.ts). One row per IP address and path.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
