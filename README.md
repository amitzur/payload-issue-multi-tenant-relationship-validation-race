# Repro: plugin-multi-tenant relationship validation race

Minimal standalone reproducer for a race condition in `@payloadcms/plugin-multi-tenant@3.84.1` against `@payloadcms/db-mongodb@3.84.1`.

## The bug

When a tenant-enabled collection is referenced from an `array` field on another tenant-enabled collection, creating a document with multiple rows that each reference a tenant-scoped item intermittently fails with per-row validation errors — even though every referenced id exists, belongs to the correct tenant, and is otherwise valid.

### Root cause

1. The multi-tenant plugin auto-injects `filterOptions` on every relationship pointing at a tenant-enabled collection.
2. Payload's relationship validator runs `validateFilterOptions`, which calls `payload.find` to check that the chosen id is in the allowed set.
3. Payload validates array rows in parallel via `Promise.all`. With N rows each holding a tenant-scoped relationship, N concurrent `payload.find` calls run **on the same MongoDB session inside the create's transaction**.
4. MongoDB rejects all but one with: `MongoServerError: Given transaction number X does not match any in-progress transactions on session Y`.
5. `validateFilterOptions` swallows the error in its `catch` and returns an empty allow-list, so the field is reported as invalid for every row whose query lost the race.

This is structurally adjacent to [#4078](https://github.com/payloadcms/payload/issues/4078) / [#4087](https://github.com/payloadcms/payload/pull/4087) — that fix made `validateFilterOptions` honor the transaction, but didn't address N validators in the *same* transaction trying to use the session concurrently. The multi-tenant plugin makes this very easy to hit because it auto-injects `filterOptions` on every tenant-scoped relationship — the user's schema never declares one.

## What this reproducer does

- Spins up an in-memory MongoDB replica set (transactions require a replica set).
- Boots Payload with three tenant-enabled collections via the multi-tenant plugin:
  - `tenants`
  - `items` (tenant-enabled)
  - `holders` (tenant-enabled, has `rows: array` of `relationship → items`)
- Creates one tenant + 8 items in that tenant.
- Tries 5 times to create a holder whose `rows` reference all 8 items.

**Expected:** all 5 trials pass.
**Actual:** typically 1–4 trials per run fail with per-row validation errors.

## Run it

```bash
pnpm install
pnpm repro          # boots mongo via docker-compose, then runs the reproducer
```

`pnpm repro` runs `docker compose up -d --wait` first, which starts a single-node MongoDB replica set on `localhost:27117`. Subsequent runs reuse the container.

```bash
pnpm db:up          # start the docker mongo on its own
pnpm db:down        # stop it and remove the volume
```

Requires Docker and `docker compose` (v2+). Each run uses a unique database name and drops it on exit, so no state accumulates between runs.

## Layout

- `docker-compose.yml` — single-node mongo:8.0.20 replica set on port 27117.
- `payload.config.ts` — Payload config: collections + multi-tenant plugin.
- `src/repro.ts` — connect, init, seed, trials, summary.

## Notes

- The user-visible message is `"This field has the following invalid selections: ..."` (from the relationship validator's filterOptions check, which is what fires when the swallowed transaction error returns an empty allow-list). The issue description's wording (`"This relationship field has an invalid relationship"`) refers to a sibling code path on the same validator; both surface the same underlying race.
- The reproducer pre-creates collections via `model.createCollection()` after init. Without that, Mongoose's lazy collection creation can race with the very first transaction commit and produce an unrelated startup error (`"Collection namespace 'test.tenants' is already in use"`). Pre-creating isolates the bug we're actually reproducing.
- Item seeding is sequential, not parallel — the bug is about ONE create with N relationship rows, not about parallel top-level creates.

## Environment

- Node.js: v24.x
- Docker / docker compose v2+
- payload: 3.84.1
- @payloadcms/db-mongodb: 3.84.1
- @payloadcms/plugin-multi-tenant: 3.84.1
