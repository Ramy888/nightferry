# Secret indexes

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical) as it was in May 2024: the secrets, and
the migration that adds one index on their folder and user.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `f4de52e714d38dbe07f91499ab02f08e629bd958`, just before the migration: the schema and the writes in `oldWriters`.
- `19bbc2ab267d2ebbb8a9a584089d138044154138`, which has the migration
  `20240522225402_secrets-index-on-folder-id-user-id.ts`. It changes no write, so `newWriters` are the same.

## What was adapted

- `migrations/20240522225402_secrets-index-on-folder-id-user-id.ts` is rewritten to run while the app writes, as the next
  section says. It delivers upstream's index under the same name.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves a
  column of an insert undefined, Knex writes `DEFAULT`; the writer leaves the column out, which stores the same.
- The update has its columns in the order in which `updateSecret` picks them. The helper that picks them is not among the
  sources, so that order could not be confirmed; what is stored does not depend on it.

## What changed in the migration

Upstream builds the index with a plain `CREATE INDEX` inside Knex's transaction. With 1,000,000 secrets that blocked
`update-secret` for 728 ms (median of 3 runs), over the bound of 250 ms.

- The migration runs outside a transaction and builds the index with `CREATE INDEX CONCURRENTLY`, which no read or write of the
  table waits for. It does wait itself for transactions that were already open, so a long one delays it.
- It can run again after an interruption: `ensureIndex` keeps a finished index, waits for a build that is still running, and
  drops and rebuilds one that a failed build left invalid.
- Rolling back uses `DROP INDEX CONCURRENTLY IF EXISTS`, where upstream's plain drop would make reads wait too.

No row, column or write changes, so both releases work before, during and after it, and no contract step is needed.

## What is this project's own

Everything else. `migrations/20240522000000_base.ts` creates `secrets` with every column of upstream's schema file. Upstream's
earlier migrations confirm the types, the foreign keys, the trigger that sets `updatedAt` and the only other index, on
`secretBlindIndex`. They were read from the files, not from a database. The parent tables hold only the id.

One seeded secret in ten is personal: a user's own value for the shared secret before it. The others have no user, so the
index holds many nulls.

## What is left out

- The versions, tags and references that both services write next, which are in other tables.
- `bulkUpdateNoVersionIncrement`, an insert with `ON CONFLICT` that updates secrets which exist: the judge counts every insert
  that succeeds as a new row, and would take these for lost ones.
- `deleteMany`: the judge counts rows, and would take them for lost ones.

## What to know when judging

Upstream's plain `CREATE INDEX` lets reads go on and blocks every write to the table until the index is built. No write fails and no
data changes, so what is wrong with it only shows in how long a write waits.
