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

- `migrations/20260316124623_certificate-cleanup.ts` was rewritten to run while the app serves traffic (see below). Upstream's
  version is kept in `test/judge/originals/certificate-expiry-index`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## The rewrite for a running app

Upstream's plain `CREATE INDEX` held SHARE on `certificates` for the whole build: under load `import-certificate` waited 808 ms
(median of 3 runs) against a bound of 250 ms. The rewrite delivers the same schema and data:

- It exports `config = { transaction: false }`. The table of settings and its `updatedAt` trigger are created, unchanged, in a
  transaction of their own with `lock_timeout` 100 ms that gives up its place in the queue behind a lock on `projects` and
  tries again (`briefly`), so it comes whole or not at all.
- `idx_certificates_not_after` is built with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` through `ensureIndex`, on a connection
  of its own with no transaction. Writes to `certificates` go on during the build; an index an interrupted run left invalid is
  rebuilt, and one of the same name with another definition is refused.
- `down` drops the trigger and the table in a short transaction, then the index with `DROP INDEX CONCURRENTLY IF EXISTS`. Both
  `up` and `down` can run again after an interruption.

- Both `up` and `down` first refuse to run inside a transaction, with an error that says to apply the migration with
  `transaction: false`: nothing here proves that a runner honours `config`, and a concurrent build inside a transaction would
  fail obscurely, after the table of settings was already created.

Nothing is renamed or dropped. Whether either release reads or writes `certificate_cleanup_configs` or
`idx_certificates_not_after` is decided by `writers.ts`, the evidence for both releases: there `newWriters` are `oldWriters`,
whose only statements are the insert of `import-certificate` and the update of `revoke-certificate` on `certificates`. On that
evidence no contract step is needed; a release with other writes would have to be checked against it again.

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

A plain `CREATE INDEX` lets reads go on and blocks every write to the table until the index is built and the transaction ends. No
write fails and no data changes: what is wrong with it only shows in how long a write waits.

The foreign key of the new table also locks `projects` against writes until the transaction ends. Nothing here writes to it.
