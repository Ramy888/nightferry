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

- `migrations/20240910070128_add-pki-key-usages.ts` was upstream's word for word; it is now rewritten to run while the app
  writes (see below). `certificate-types.ts` has the two members of upstream's enum that it names, as an object.
  Upstream's version stays in `test/judge/originals/certificate-key-usages/`.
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

## The rewrite

The migration gives both tables the same columns and every row from before the same usages as upstream's, without
holding up the writes:

- It runs outside a transaction (`config = { transaction: false }`). Each of the four `ADD COLUMN IF NOT EXISTS` commits on
  its own: a nullable column without a default changes only the catalog. Every step that takes a strong lock waits at most
  100 ms for it (`briefly` from `../certificates/online.ts`), then lets the queued writes through and tries again. No step
  holds a lock on one table while it waits for the other, so it cannot deadlock with `issue-certificate`.
- The trigger function `pki_key_usage_defaults()`, on both tables as `trg_certificate_templates_pki_key_usage_defaults` and
  `trg_certificates_pki_key_usage_defaults`, gives a row written with neither column the usages of the rows from before.
  That is how the running release writes. The next release writes `keyUsages` itself, so the trigger leaves its rows alone:
  its templates keep a NULL `extendedKeyUsages`, as with upstream.
- The rows from before are filled after the triggers exist, by id, 5,000 templates or 1,000 certificates per short
  transaction, and only where both columns are NULL. `runBackfill` walks an integer key, and these tables have only a uuid.
  Running it again goes on where it stopped, and changes nothing once it has finished.
- `down` drops the triggers and their function, and keeps the columns and their usages: no migration here drops a column.
- `contract/20240910070129_drop-pki-key-usage-defaults.ts`, which a person signs and runs once no running release writes
  without usages, drops the triggers. Its `down` brings them back and fills what was written without them.

## What to know when judging upstream's version

Every statement runs in one transaction. From its first `ALTER TABLE`, no template can be written, and no certificate that
names one; from the second, no certificate at all. Two updates then rewrite every certificate, one after the other.

A certificate being issued holds a lock on `certificates` while its foreign key waits for `certificate_templates`, and the
migration takes the two in the opposite order. Postgres may therefore end either of them with 40P01.

After the migration the running release still stores no usages with a new certificate. Upstream leaves these empty, so the
agree queries only ask about rows from before.
