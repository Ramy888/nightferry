# Certificate key usages

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates, the templates
they are issued from, and the migration that records on both what a key may be used for.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at these commits:

- `a8fd83652d9d3fcf285cd7fb0ff69c0c93721d5f`, just before the migration: the schemas and, except for `issue-certificate`, the
  writes in `oldWriters`.
- `4e6b289e1bbdc446fdb766f3666930148b4a559a`, which shipped the migration `20240910070128_add-pki-key-usages.ts`: the writes to
  the templates in `newWriters`. They store `keyUsages` and not `extendedKeyUsages`.
- `80cecbb937c494aaebaf65c2a220e1e40113f4b6`, from April 2025: `issue-certificate`.

The migration was changed before it was released: its first version, at `1c749c84f201ea9dce99844cb357ce1394e09f18`, touched only
the templates. The one that shipped gives the certificates the two columns too, and updates the whole table twice.

## What was adapted

- `migrations/20240910070128_add-pki-key-usages.ts` is rewritten to run while the app writes; see below. `certificate-types.ts`
  has the two members of upstream's enum that it names, as an object.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- The sources of September 2024 do not have the service that issues certificates. `issue-certificate` is the call of April 2025,
  for the running release without the two columns that this migration adds.

## What is this project's own

Everything else. `migrations/20240910000000_base.ts` creates both tables with every column, default, constraint and index that
upstream's migrations give them up to this one. The parent tables hold only the columns that foreign keys and the writes use.
What could not be confirmed:

- the name of the table of certificate collections;
- whether the release that shipped already stores the usages of a certificate it issues: its schema has both columns, but the
  service that issues is not among its sources.

## What is left out

The deletes of templates and certificates: the judge counts rows, and would take them for lost ones.

## What the rewrite changed

The migration adds the same four nullable columns and fills the rows that exist with the same values, but not in one transaction:

1. Each column is added in its own short transaction, with the usages as its default, and the default is dropped again before
   the commit. Postgres gives a constant default to the rows that exist without writing them, and they keep it.
2. A trigger on each table, `<table>_keyUsages`, calls `fill_certificate_key_usages()`, which fills either column when a write
   leaves it empty: `keyUsages` with `digitalSignature` and `keyEncipherment`, `extendedKeyUsages` with an empty list. What a
   release does store is kept.
3. Rows that are still empty, because they were written between the first two steps, are filled at most 1,000 to a transaction.
   The batches follow the pages of the table, not the random ids, so each touches few pages, and after each the migration rests
   for as long as the batch took.

An earlier version added the columns empty and filled every row in batches. Certificates were still held up for 279 ms in the
rehearsal, with no lock to explain it, so now the rows from before are not rewritten at all.

Every statement that waits for a lock on the tables gives up after 50 ms and is tried again after a pause, so writes never
queue behind it for long.

When it is interrupted, run it again: it skips the columns that exist and the rows that are filled.

Four things to know:

- It does not use `runBackfill` from `src/backfill/backfill.ts`, which needs an integer key. These tables have only a uuid.
- The rows from before keep their `updatedAt`. Upstream's updates set it to the time of the migration; here only the few rows
  that the batches fill get a new one.
- Upstream leaves the usages of a certificate that the running release issues after the migration empty. Here the trigger fills
  them, so an empty value no longer tells that nothing was stored.
- The triggers stay. The next release still creates templates without `extendedKeyUsages`, so they can go only once every release
  stores both columns. There is no `contract/` step, because the migration replaces nothing.

`down` removes the triggers, their function and the four columns, and with the columns the usages stored in them.

## What to know when judging

This is about upstream's version, which is kept in `test/judge/originals/certificate-key-usages/`.

Every statement runs in one transaction. From its first `ALTER TABLE`, no template can be written, and no certificate that
names one; from the second, no certificate at all. Two updates then rewrite every certificate, one after the other.

A certificate being issued holds a lock on `certificates` while its foreign key waits for `certificate_templates`, and the
migration takes the two in the opposite order. Postgres may therefore end either of them with 40P01.

After upstream's migration the running release still stores no usages with a new certificate. Upstream leaves these empty, so
the agree queries only ask about rows from before.
