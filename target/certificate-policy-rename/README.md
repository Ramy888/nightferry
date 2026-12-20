# Certificate policy rename

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificate templates, the
profiles that use them, and the migration that renames templates to policies.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `b316943ffc1afe6c0f3b6809eb3a5e9e6350bd65`, just before the migration: the schemas and the writes in `oldWriters`.
- `a20c05a94ec1a71e73703a5e4ace7d87225854f3`, which shipped the migration
  `20260112182952_rename-certificate-template-to-certificate-policy.ts`: the writes in `newWriters`.

The migration was changed before it was released: its first version, at `c3e2973163e5d23b2fb8ae0a83582806e3cc8f4e`, also renamed
`certificateTemplateId` in `certificates`. The one that shipped leaves `certificates` alone.

## What was adapted

- `migrations/20260112182952_rename-certificate-template-to-certificate-policy.ts` is upstream's word for word, apart from its
  imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `updateTemplateV2` and `updateProfile` store whatever fields the caller changed. `update-policy` changes two, and
  `update-profile` the description and the template, which the service checks and stores like any other field.
- A new profile gets an API configuration from the seed, where upstream creates one in the same transaction.

## What is this project's own

Everything else. `migrations/20260112000000_base.ts` creates both tables with every column, default, constraint and index that
upstream's migrations give them up to this one. The parent tables hold only the columns that foreign keys and the writes use.
What could not be confirmed:

- the names of the tables for EST and ACME configurations, which follow the one for API configurations;
- the values inside the JSON columns, such as `digital_signature`, which upstream takes from constants.

The seed has 100,000 templates instead of a million certificates, because people write them one by one.

## What is left out

The deletes of templates and profiles: the judge counts rows, and would take them for lost ones.

## What to know when judging

The renames take no time, but from then on every write of the running release to the old names fails: 42P01 for the table,
42703 for the column. The judge also reports the old table and column as destroyed.

Both renames run in one transaction, the table of templates first. A profile being created holds a lock on the profiles while
its foreign key waits for the templates, so Postgres may end either side with 40P01.

A view under the new name does not solve it: the judge wants a table there, as upstream leaves one. A safe rewrite adds the
new table and column beside the old ones, keeps both sides equal with triggers in both directions, and copies the old rows in
batches. Dropping the old names is for a later release.
