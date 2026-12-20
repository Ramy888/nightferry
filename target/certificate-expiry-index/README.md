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

- `migrations/20260316124623_certificate-cleanup.ts` is upstream's word for word, apart from its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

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
