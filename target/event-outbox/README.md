# Event outbox

The transactional event outbox from [Infisical](https://github.com/Infisical/infisical): a table of pending
deliveries, a store that inserts, claims and settles them, and the migrations that built it. It is the first
app Nightferry rehearses migrations for.

This is third-party code under the MIT licence (see `LICENSE`), not written in this project. It comes from
Infisical outside any `ee/` folder, at two commits:

- `2813ac37`, just before the outbox migration: the store, models, schema and the first two migrations.
- `906f7f1b37`, which added the third migration, `20261119230000_event-outbox-require-event-id.ts`. It is rewritten to
  run while the app writes; see below.

## What was adapted

Apart from that rewrite, behaviour, names, SQL and comments are upstream's. Only what it takes to run here changed:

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

## What the rewrite changed

Upstream's third migration filled every `eventId` in one UPDATE, made the column required and dropped `idempotencyKey`, all
in one transaction. The rewrite delivers the same `eventId`, required and with the same default, in steps that each commit
on their own and can each run again:

1. The default comes first, so no new row lacks an id.
2. `runBackfill` fills the old rows, 1,000 at a time with a pause of 50 ms. As upstream's UPDATE did, this stamps
   `updatedAt`.
3. A check is added NOT VALID and then validated, while writes go on. With it, `SET NOT NULL` need not read the table. The
   check is dropped again.
4. The unique index on `idempotencyKey` is dropped CONCURRENTLY, as upstream drops it. So a release from before `eventId`,
   which names that index in ON CONFLICT, must be gone before this runs, as it had to be for upstream's migration.
5. A trigger gives a row written without an `idempotencyKey` its `eventId` as one. Keys that a writer chose stay. Rows
   written before the trigger may have no key, as before.

Every strong lock is asked for with a `lock_timeout` of 100 ms and asked for again after a pause, through `briefly` in
`../certificates/online.ts`. The backfill opens a connection of its own, at the address Knex was given; TLS settings must
then be in the connection string, not in an `ssl` object.

The unique index on `consumer` and `eventId` is there since the second migration, so no other one is built.

In `src/`, the row type has a required `eventId` and no `idempotencyKey`. The statements the store sends are the same.

`contract/20261119230001_drop-idempotency-key.ts` drops `idempotencyKey` and the trigger. Nothing runs it: a person signs it
and runs it once no release needs the column. Undoing it brings the column back, but not its keys.

## What is not upstream's

Services, metrics, consumers and event definitions are left out. `online.ts` and `contract/` belong to the rewrite. `migrate.ts`, `seed.ts` and `writers.ts` are
this project's glue, not upstream's: they run the migrations with Knex (through `../migrate.ts`), fill the table,
and list the writes the store issues. `target.ts`, also this project's, tells the judge (`src/judge/`) which migration to
judge and how.
