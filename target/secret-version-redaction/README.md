# Secret version redaction

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the versions of every secret, its
largest table, and the migration that lets the value of an old version be redacted.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `0b1895fa87fdbb7d061c0bf60a6a4b2f62c83f2e`, just before the migration: the schema and the writes in `oldWriters`.
- `d6fe23149113e72169079990e3110deb254cbc17`, which has the migration `20260205204147_redact-secret-version-values.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20260205204147_redact-secret-version-values.ts` was upstream's word for word, apart from its imports, until it
  was rewritten to run while the app serves traffic (see below).
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves
  a column of an insert undefined, Knex writes `DEFAULT`; the writers leave the column out, which stores the same.

## The migration on a running app

Upstream's migration added the four columns, both foreign keys and the index in one `ALTER TABLE`, which held ACCESS
EXCLUSIVE on `secret_versions_v2` while it built the index and checked the keys: `update-secret-version` waited 268 ms.
The rewrite delivers the same schema and data in steps that each commit on their own (`config = { transaction: false }`),
so every step can run again after an interruption:

1. The four columns, in one short `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. It changes the catalog only: the new columns
   are nullable, and `isRedacted` has a constant default, which Postgres 11 and later keep in the catalog without writing
   any row. So existing versions read `false` and no backfill is needed, and `isRedacted` is `NOT NULL` at once. The
   running release leaves the column out and gets the default.
2. The index on `parentVersionId`, built `CONCURRENTLY` through `ensureIndex`, which also rebuilds one an interrupted run
   left invalid.
3. Each foreign key added `NOT VALID`, then validated in a statement of its own, which lets writes go on.

Every step that takes a strong lock goes through `briefly` in `../certificates/online.ts`: a `lock_timeout` of 100 ms, then
a pause and another try, so writes never queue long behind it. The names of the index and the keys are the ones Knex gave
them upstream.

`down` drops the keys and the index but keeps the columns and what the next release wrote in them; the running release
ignores them. Dropping the columns, which upstream's `down` did, destroys redactions and parents, so it is in
`contract/20260205204148_drop-secret-version-redaction.ts`, for a person to sign and run once no release uses them.

## What is this project's own

Everything else. `migrations/20260205000000_base.ts` creates `secret_versions_v2` with every column of upstream's schema file.
Two earlier migrations confirm the index on `folderId` and the foreign keys of `userActorId` and `identityActorId`. What could
not be confirmed:

- foreign keys of `envId`, `secretId`, `folderId` and `userId`, and any other index, which are left out;
- the lengths of text columns, that `metadata` is `jsonb`, and the trigger that sets `updatedAt`.

The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

- The running release never updates a version, only adds one, so its update is the one of `secrets_v2` that comes just before.
- `redactSecretVersionValue` also redacts replicated versions, with the same columns and a list of ids.
- The job that deletes excess versions (`pruneExcessVersions`): the judge counts rows, and would take them for lost ones.
