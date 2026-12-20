# Secret version folder index

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the versions of every secret, its
largest table, and the migration that adds an index to find the versions of a folder.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `16ea757928e46cbe399ddc680de7a87d45e5e54a`, just before the migration: the schema and the writes in `oldWriters`.
- `d873f2e50f267c5543d89e304bb239b427f67da8`, which has the migration
  `20241213122320_add-index-for-secret-version-v2-folder.ts`. It changes one read and no write, so `newWriters` are the same.

## What was adapted

- `migrations/20241213122320_add-index-for-secret-version-v2-folder.ts` is rewritten to run under load; see below.
- The writers hold the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves a
  column of an insert undefined, Knex writes `DEFAULT`; the writers leave the column out, which stores the same.

## What changed in the migration

Upstream's migration builds the index with a plain `CREATE INDEX`, which blocks every write to `secret_versions_v2` until it
is done. The rewrite leaves the same index, under the same name (`secret_versions_v2_folderid_index`), but:

- It builds the index with `CREATE INDEX CONCURRENTLY`, and `down` drops it with `DROP INDEX CONCURRENTLY`. Neither can run
  in a transaction, so the migration exports `config = { transaction: false }`.
- It is safe to run again after an interruption. `ensureIndex` waits for a build that still runs, keeps a finished index, and
  drops and rebuilds an invalid one.
- The index name is written out in the migration and used in raw SQL; Knex does not derive it.
- It sets no `lock_timeout`. The build lets writes go on while it waits for older transactions to end, and a timeout would
  only make it fail. One long transaction can therefore delay the migration, but not the app.

The migration's test writes while the index is built, and checks that every write stored the folder of its secret.

## What is this project's own

Everything else. `../secret-version-slice.ts` has the tables, the seed and the writes that `../secret-version-actor` uses too.
The tables are those of `../secret-version-redaction` without the actor columns, which came later, and without this index.
What `../secret-version-redaction/README.md` says could not be confirmed about `secret_versions_v2` holds here too.

## What is left out

The job that deletes excess versions (`pruneExcessVersions`): the judge counts rows, and would take them for lost ones.

## What to know when judging

This is about upstream's original. A plain `CREATE INDEX` lets reads go on and blocks every write to the table until the index is built. No write fails and no
data changes, so on a small copy the migration looks harmless: what is wrong with it only shows in how long a write waits.
