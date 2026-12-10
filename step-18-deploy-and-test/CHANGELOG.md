# Changelog

What changed for the people who use the server, newest first. How versions are numbered is in `RELEASE.md`. Cloudflare's version IDs say which upload each release was.

## Unreleased

Nothing yet.

## 1.0.0 (2026-12-09)

The first production release: 32 tools and 4 widgets, carried over from step 17.

- **Added:** separate staging and production servers, each with its own databases, cache, queues and secrets.
- **Added:** a pipeline that tests every push, checks staging (smoke test, cross-tenant suite, evals) and waits for a person before production.
- **Changed:** the server has a new address, so clients connected to step 17 connect again.
- **Database:** nothing to undo. The schema is step 17's.

Commit `29b9000`. Production `fde9dcf1-8221-4e8b-b63e-1552b0a18bd9`, staging `27c68484-ed39-4d1a-b595-38ab560c7e9d`.
