# Metadata certificate

A slice of [Infisical](https://github.com/Infisical/infisical): the metadata people attach to secrets, identities and users,
and the migration that lets certificates and certificate requests have metadata too.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `70d7230eba290890beeaf5675649bdb899d24a84`, just before the migration: the schema and `revoke-certificate`.
- `2b4a77aea5e759cb76eda8d61249b7df1deb7283`, which has the migration
  `20260227211617_add-certificate-to-resource-metadata.ts`: the two writes that only `newWriters` have.

The sources at the first commit have no write to `resource_metadata`. `add-secret-metadata` is therefore the one in the sources
of `../secret-version-redaction`, at `0b1895fa87fdbb7d061c0bf60a6a4b2f62c83f2e`, from about three weeks earlier.

## What was adapted

- `migrations/20260227211617_add-certificate-to-resource-metadata.ts` is rewritten to run while the app writes, and split
  into four files; see below. Upstream's version is kept in `test/judge/originals/metadata-certificate`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves a
  column of an insert undefined, Knex writes `DEFAULT`; the writers leave the column out, which stores the same.

## What the rewrite changed

Under load, upstream's migration blocked `revoke-certificate` for 345 ms (median of 3 runs), and `add-secret-metadata` queued
behind its locks on `resource_metadata`. The rewrite delivers the same columns, indexes and foreign keys in four files. Each
exports `config = { transaction: false }`, commits every step on its own, and can run again after an interruption. The
helpers are in `online.ts`.

1. `20260227211617`: the three nullable columns, with `ADD COLUMN IF NOT EXISTS`. ACCESS EXCLUSIVE on `resource_metadata`,
   but only for a change to the catalog, as no row is rewritten. Before, that lock lasted through the key checks and index
   builds below.
2. `20260227211618`: both indexes, built CONCURRENTLY with `ensureIndex`. That rebuilds an index an interrupted run left
   invalid. Writes to `resource_metadata` go on during the builds; before, a plain `CREATE INDEX` held them up.
3. `20260227211619`: both foreign keys, added NOT VALID, so no row is read. Each takes SHARE ROW EXCLUSIVE on
   `resource_metadata` and on `certificates` or `certificate_requests` for a moment only, in a transaction of its own. Before,
   validating keys held that lock on `certificates`, which held up `revoke-certificate`. A key that is already there is left
   alone.
4. `20260227211620`: `VALIDATE CONSTRAINT` for each key, in a statement of its own. That takes SHARE UPDATE EXCLUSIVE on
   `resource_metadata` and ROW SHARE on the table it points to, which no write of either release waits for.

The statements that take a strong lock (1, 3 and 4) run through `briefly` from `../certificates/online.ts`. That sets a
`lock_timeout` of 100 ms and asks again after a pause. The index builds have no `lock_timeout`: their lock blocks no write,
and a timeout would only leave an invalid index behind.

The new columns are empty, and no release writes them before the migration ends, so there is nothing to backfill and no
trigger is needed to keep two shapes in step.

Going back drops the indexes and the keys, but keeps the three columns and anything written to them; upstream dropped them.
Neither release needs them gone, so there is no contract file.

## What is this project's own

Everything else. `migrations/20260227000000_base.ts` creates `resource_metadata` with every column of upstream's schema file.
Upstream's earlier migrations confirm the types, the foreign keys, the check on the value, and that it has no index besides
the primary key and no trigger for `updatedAt`. They were read from the files, not from a database.

**Upstream's `certificate_requests` is partitioned** by `createdAt`, with one partition a month for twenty years. Here it is a
plain table with upstream's primary key, the id and `createdAt`, which is what the new foreign key needs. On a partitioned
table Postgres keeps a foreign key for every partition as well, so adding and validating one behaves differently there. A
rewrite that is safe here is not proven for upstream's own database.

What could not be confirmed: the names of the parent tables, above all `dynamic_secrets`. The parent tables hold only the
columns that foreign keys, the migration and the writes use.

## What is left out

- The running release never updates metadata: it deletes all entries of a secret and inserts them again. The delete is left
  out, as the judge counts rows and would take them for lost ones. The only update here is the one of a certificate.
- `copyMetadataFromRequestToCertificate` and `copyMetadataFromCertificate`, which send the same inserts.
- The import of a certificate, which writes to many columns this slice does not have.

## What to know when judging

This is about upstream's migration. Everything runs in one transaction. Adding a column takes a lock that nobody can read or write past, and Postgres keeps it
while it checks every row for two foreign keys and builds two indexes, although all new columns are still empty. A foreign key
also blocks writes to the table it points to, so a certificate cannot be revoked until the transaction ends either.
