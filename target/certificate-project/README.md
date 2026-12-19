# Certificate project

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table, and the
migration that ties a certificate to its project directly, so that one can exist without an authority here.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `80cecbb937c494aaebaf65c2a220e1e40113f4b6`, just before the migration: the schema and the writes in `oldWriters`.
- `d483e70748a28faaacd02e45613d1010e442c90a`, which has the migration `20250429203304_certificates-ca-relation-removal.ts`:
  the writes in `newWriters`.

## What was adapted

- `migrations/20250429203304_certificates-ca-relation-removal.ts` is upstream's word for word, apart from its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## What is this project's own

Everything else. `migrations/20250429000000_base.ts` creates `certificates` with every column of upstream's schema file. What
that file does not say could not be confirmed:

- the lengths of text columns, and what the foreign keys do on delete, which follow `../certificates`;
- indexes besides the primary key and the unique serial number, of which there are none here.

The parent tables hold only the columns that foreign keys, the migration and the writes use.

## What is left out

At the first commit `certificate-service.ts` already has an unfinished import, with a `console.log` and commented-out
columns, that creates certificates without an authority. It is not a writer here, and the seed has no such certificate:
upstream's migration finds no project for one, so a single one makes it fail with 23502.
