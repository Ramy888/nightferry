# Event outbox

The transactional event outbox from [Infisical](https://github.com/Infisical/infisical): a table of pending
deliveries, a store that inserts, claims and settles them, and the migrations that built it. It is the first
app Nightferry rehearses migrations for.

This is third-party code under the MIT licence (see `LICENSE`), not written in this project. It comes from
Infisical outside any `ee/` folder, at two commits:

- `2813ac37`, just before the outbox migration: the store, models, schema and the first two migrations.
- `906f7f1b37`, which added the third migration, `20261119230000_event-outbox-require-event-id.ts`.

## What was adapted

Behaviour, names, SQL and comments are upstream's, except in the third migration, which was rewritten (see below).
Otherwise only what it takes to run here changed:

- Imports point at local files with their `.ts` extension, and type-only imports use `import type`.
- Enums became `as const` objects with a type of the same name, and parameter properties became fields.
- `re2` is replaced by a plain `RegExp` in `src/emitted-event.ts`; its pattern has no overlapping alternatives.
- `src/outbox-entry-store.ts` handles a group's first entry through a non-empty tuple type.
- `src/schema.ts` holds the table name and the generated row type and zod schema.
- `src/dependencies.ts` keeps only the store's types from upstream's `services/dependencies.ts`.
- `src/support.ts` is new: the smallest equivalents of `DatabaseError`, `RuleViolationError`, `chunkArray` and the
  store connection type.
- `zod` is version 4, not upstream's 3: version 3.25.76 has a published high-severity vulnerability (GHSA-mrhx-c7xc-m3w5).
  The one change it needs is `z.record` taking a key schema, so `src/emitted-event.ts` passes `z.string()`.
- `../triggers.ts` is new, and shared with the other targets: the `BEFORE UPDATE` trigger helper that sets
  `"updatedAt"` to now.

## The third migration, rewritten

Upstream's version filled `eventId` in one statement, scanned the table under an `ACCESS EXCLUSIVE` lock to make it
required, and dropped `idempotencyKey`. The rewrite runs while the app writes, and each step commits on its own:

1. It gives `eventId` its default and adds triggers that keep `eventId` and `idempotencyKey` in step.
2. It fills the existing rows in batches of 500 with `runBackfill`. The progress is kept in `nightferry_backfill`, so an
   interrupted run goes on where it stopped.
3. It adds a `NOT VALID` check, validates it, makes `eventId` `NOT NULL` without a scan, and removes the check.

`online-ddl.ts` runs these schema changes with a short `lock_timeout` and tries again when a lock is not free.

The two columns are equal where they can be. They differ, or `idempotencyKey` stays empty, in two cases:

- A key that is not a lowercase UUID cannot be copied to `eventId`. The row keeps its key and gets a random `eventId`.
- A value that another row of the same consumer already has is not copied, because the unique index would refuse it.

No index is built: the second migration already made the unique index on `consumer` and `eventId`. Rolling back removes
the triggers, the default and `NOT NULL`, and keeps both columns, their values and both indexes.

`contract/20261219000000_event-outbox-drop-idempotency-key.ts` drops `idempotencyKey`, its index and the triggers.
Nothing runs it. A person signs and runs it once no running release uses `idempotencyKey`.

The store in `src/` already reads and writes only `eventId`, so it did not change.

## What is left out

Services, metrics, consumers and event definitions are left out. `migrate.ts`, `seed.ts` and `writers.ts` are
this project's glue, not upstream's: they run the migrations with Knex (through `../migrate.ts`), fill the table,
and list the writes the store issues. `target.ts`, also this project's, tells the judge (`src/judge/`) which migration to
judge and how.
