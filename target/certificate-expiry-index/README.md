# Certificate expiry index

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table, and the
migration that prepares the clean-up of expired certificates with an index on their expiry date and a table of settings.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `348e4f9cdc6ee125839cb365cb8e03cabbc1af98`, just before the migration: the schema and the writes in `oldWriters`.
- `3356c4f017d1ff0fd335c121f39ae53a6ae94ebc`, which shipped the migration `20260316124623_certificate-cleanup.ts`. Its
  certificate services are the same, so `newWriters` are too.

The migration was changed before it was released: its first version, at `0c30a50b62446d11c3a591b87e49ce9f307ba483`, indexed the
status together with the expiry date and had other settings. The one that shipped indexes the expiry date alone, and has
`postExpiryRetentionDays` among its settings.

## What was adapted

- `migrations/20260316124623_certificate-cleanup.ts` delivers upstream's schema, rewritten to run while the app writes; see
  below. The definition of the table of settings is upstream's word for word.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## What changed in the migration

Upstream's version blocked `revoke-certificate` for 1085 ms (median of 3 runs) while it built the index. Now:

- The index is built with `CREATE INDEX CONCURRENTLY`, which lets writes to `certificates` go on. `ensureIndex` rebuilds an index
  that an interrupted build left invalid; `IF NOT EXISTS` alone would keep it.
- The migration runs outside Knex's transaction, as a concurrent build must. The table of settings, its foreign key and its
  trigger are created in one short transaction of their own, so they are there together or not at all.
- That transaction waits at most 200 ms for each lock. If `projects` is busy for longer, the migration fails with `55P03` and can
  be run again. Its `SET LOCAL` covers nothing outside the transaction.
- The index is built and dropped on a connection of its own, with its own limit of 200 ms for each lock wait, which is reset before
  the connection goes back to the pool. The limit is on waiting, not on how long the build runs. A concurrent build or drop also
  waits for older transactions on the table, so it is tried up to 10 times, 300 ms apart, before the migration fails with `55P03`.
  That can leave an invalid index, which writes still maintain, until the migration is run again and rebuilds it.
- The foreign key is not added as `NOT VALID` first: its table is new and empty, so there are no rows to check.
- `down` drops the index concurrently in the same way, then the trigger and the table of settings in one short transaction.

Both releases write to `certificates` as before, so no trigger has to keep two shapes in step, and nothing is left to contract.

## What is this project's own

Everything else. `migrations/20260316000000_base.ts` takes `certificates` from `../certificate-order-id`, without the columns
that came after March 2026 and with the index on the SHA-256 fingerprint. That gives it every column, default, constraint and
index of upstream's schema file and earlier migrations. What could not be confirmed is the name of the table of settings.

The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

- Writes to the table of settings, and the job that deletes expired certificates: neither is among the sources. The judge would
  also take the deleted rows for lost ones.
- The issue of certificates: its service is not among the sources of March 2026. `import-certificate` is an insert into the same
  table.

## What to know when judging

Upstream's plain `CREATE INDEX` lets reads go on and blocks every write to the table until the index is built and the transaction
ends. No write fails and no data changes: what is wrong with it only shows in how long a write waits.

The foreign key of the new table also locks `projects` against writes until its transaction ends. Nothing here writes to it.
