# Event outbox

The transactional event outbox from [Infisical](https://github.com/Infisical/infisical): a table of pending
deliveries, a store that inserts, claims and settles them, and the migrations that built it. It is the first
app Nightferry rehearses migrations for.

This is third-party code under the MIT licence (see `LICENSE`), not written in this project. It comes from
Infisical outside any `ee/` folder, at two commits:

- `2813ac37`, just before the outbox migration: the store, models, schema and the first two migrations.
- `906f7f1b37`, which added the third migration, `20261119230000_event-outbox-require-event-id.ts`.

## What was adapted

Behaviour, names, SQL and comments are upstream's. Only what it takes to run here changed:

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

Services, metrics, consumers and event definitions are left out. `migrate.ts`, `seed.ts` and `writers.ts` are
this project's glue, not upstream's: they run the migrations with Knex (through `../migrate.ts`), fill the table,
and list the writes the store issues. `target.ts`, also this project's, tells the judge (`src/judge/`) which migration to
judge and how.
