# Secret version redaction

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the versions of every secret, its
largest table, and the migration that lets the value of an old version be redacted.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `0b1895fa87fdbb7d061c0bf60a6a4b2f62c83f2e`, just before the migration: the schema and the writes in `oldWriters`.
- `d6fe23149113e72169079990e3110deb254cbc17`, which has the migration `20260205204147_redact-secret-version-values.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20260205204147_redact-secret-version-values.ts` delivers upstream's schema and data, but is rewritten to run
  while the app serves traffic; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. Where a service leaves
  a column of an insert undefined, Knex writes `DEFAULT`; the writers leave the column out, which stores the same.

## How the migration runs online

Upstream's version did everything in one transaction, so the index build and the checks of the foreign keys ran under the
`ACCESS EXCLUSIVE` lock of the first `ALTER TABLE`. Now the migration runs outside a transaction, one step at a time:

1. Each column is added by its own `ALTER TABLE`. `isRedacted` is `NOT NULL DEFAULT false` from the start: the running release
   inserts versions without naming it, so without the default its rows would be `NULL`, or refused. Postgres keeps a constant
   default in the catalog, so there is nothing to backfill, and the `updatedAt` trigger does not fire on old versions.
2. The index on `parentVersionId` is built `CONCURRENTLY`.
3. Each foreign key is added `NOT VALID` and then validated by a statement of its own. Validating takes a
   `SHARE UPDATE EXCLUSIVE` lock on `secret_versions_v2`, which does not conflict with the `ROW EXCLUSIVE` lock of a write; a
   test holds that lock and writes. It does conflict with a vacuum or another schema change.

A statement that takes a strong lock waits at most 100 ms for it, then lets the writes behind it pass and tries again, up to 50
times. Validating does the same with 2 s. `up` and `down` refuse to run inside a transaction, which would keep every lock to
the end. If a long transaction outlasts that, the migration fails; run it again and it continues with what is missing. An index
that was left invalid is built again. After a killed process Knex may still hold its own migration lock, which
`knex migrate:unlock` frees.

`down` drops the foreign keys and the index, one at a time. Unlike upstream's it keeps the four columns and what is stored in
them: the running release ignores them, and the next one may still write them. Running `up` again adopts them. Without the keys,
deleting a user or a parent version leaves its id behind; validating the key then fails until that id is set to `NULL`.
Dropping the columns is for a person to do, once the next release is gone for good. It has no file in `contract/`, because
nothing is left to drop after a migration that succeeded.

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
