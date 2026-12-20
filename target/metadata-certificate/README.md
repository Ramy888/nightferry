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

- `migrations/20260227211617_add-certificate-to-resource-metadata.ts` is rewritten so that it can run while the app writes; see
  "What the rewrite changed". Upstream's own text is in `test/judge/originals/metadata-certificate/`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves a
  column of an insert undefined, Knex writes `DEFAULT`; the writers leave the column out, which stores the same.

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

## What was wrong with the original

Everything ran in one transaction. Adding a column takes a lock that nobody can read or write past, and Postgres kept it
while it checked every row for two foreign keys and built two indexes, although all new columns were still empty. A foreign key
also blocks writes to the table it points to, so a certificate could not be revoked until the transaction ended either.

## What the rewrite changed

The columns, foreign keys and indexes are the same, but no transaction spans them, so each statement gives up its locks at once:

1. The new columns are added empty, which changes only the catalog.
2. Each foreign key is added `NOT VALID`, which checks no row, and validated by a second statement that lets writes through.
3. Both indexes are built `CONCURRENTLY`. They are now named `idx_resource_metadata_certificate_id` and
   `idx_resource_metadata_certificate_request_id`; the foreign keys keep the names Knex gave them.

Both releases can write throughout: the running one leaves the new columns out, which stores NULL. Nothing needs a backfill, a
trigger or a `contract/` step.

A statement gives up after waiting 2 s for a lock, or after 10 s in all, and the migration then fails. It can run again from
wherever it stopped: it skips what is there and rebuilds an index whose build failed. While step 1 or 2 waits for a lock behind a
long transaction, writes queue behind it, for up to those 2 s. Run it when no long transaction is open.

`down` drops the indexes `CONCURRENTLY` and then the three columns, which loses which certificate or request an entry belonged to.
Postgres drops each foreign key along with its columns, so `down` does not name them.
Roll the app back first, as the next release writes to these columns.
