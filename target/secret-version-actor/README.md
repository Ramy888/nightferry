# Secret version actor

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the versions of every secret, its
largest table, and the migration that records on each version which user or machine identity wrote it.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `3badcea95b60624038373cbdeef91ebc805f1eed`, just before the migration: the schema and the writes in `oldWriters`.
- `b7640f2d0332fdf3642c764b0fe9ade904343459`, which has the migration `20250305131152_add-actor-id-to-secret-versions-v2.ts`:
  the writes in `newWriters`.

## What was adapted

- `migrations/20250305131152_add-actor-id-to-secret-versions-v2.ts` is upstream's word for word, apart from its imports.
- The writers hold the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves a
  column of an insert undefined, Knex writes `DEFAULT`; the writers leave the column out, which stores the same.

## What is this project's own

Everything else. `../secret-version-slice.ts` has the tables, the seed and the writes that `../secret-version-folder-index`
uses too. The tables are those of `../secret-version-redaction` without the three columns this migration adds. What could not
be confirmed:

- what `../secret-version-redaction/README.md` says about `secret_versions_v2`;
- the values of `actorType` (`user` and `identity`), which upstream takes from an enum that is not among the sources.

## What is left out

- The job that deletes excess versions (`pruneExcessVersions`): the judge counts rows, and would take them for lost ones.
- The versions without an actor, which upstream's next release stores with the type of the platform: no service among the
  sources writes one through the functions that the writers stand for.

## What to know when judging

Both foreign keys are added in the transaction that adds their columns, which are still empty. Postgres checks every row all
the same, and until it is done the transaction holds the lock that blocks every read and write of the table. How long that takes
grows with the table: with 1,000,000 rows on a laptop it was 185 ms, under the judge's bound of 250 ms, so the judge called the
original safe there.
