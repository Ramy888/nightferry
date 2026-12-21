# Folder index

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the folders that secrets are kept in,
and the migration that adds an index to find a folder by its parent and name.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `8de7261c9aa29af638722b86bc29b1c188d3d5df`, just before the migration: the schema and the writes in `oldWriters`.
- `003f2b003dfccd832cda6e3efb5fdacbc80551ee`, which has the migration `20250319134021_recursive-folder-index.ts`. It changes
  how folders are read and no write, so `newWriters` are the same.

## What was adapted

- `migrations/20250319134021_recursive-folder-index.ts` was rewritten to run while the app serves traffic (see below).
  Upstream's version is kept in `test/judge/originals/folder-index`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## The rewrite for a running app

Upstream's plain `CREATE INDEX` held SHARE on `secret_folders` for the whole build: under load `create-folder` waited 582 ms
(median of 3 runs) against a bound of 250 ms. The rewrite delivers the same schema and data:

- It exports `config = { transaction: false }` and builds `secret_folders_parentid_name_index`, the name Knex gave upstream's
  index, with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` through `ensureIndex`, on a connection of its own with no transaction.
  Writes to `secret_folders` go on during the build. An index an interrupted run left invalid is rebuilt, and one of the same
  name with another definition is refused.
- `down` drops the index with `DROP INDEX CONCURRENTLY IF EXISTS`, so it lets writes go on and can run again.
- As upstream, both do nothing when `parentId` or `name` is missing.
- Both refuse to run inside a transaction, with an error that says to apply the migration with `transaction: false`.

Nothing is renamed or dropped, and no write changes (`newWriters` are `oldWriters`), so no trigger or contract step is needed.

## What is this project's own

Everything else. `migrations/20250319000000_base.ts` creates `secret_folders` with every column of upstream's schema file.
Upstream's earlier migrations confirm the types, the foreign keys, the trigger that sets `updatedAt`, and that the primary
key is the only index. They were read from the files, not from a database.

The seed makes one tree of folders in each of 50 environments. That a root folder is called `root` could not be confirmed. The
table of environments holds only the id, which is all the foreign key uses.

## What is left out

- The version of a folder that both services insert next, which is in another table.
- `updateManyFolders`, which sends the same update without the condition on `isReserved`.
- `deleteFolder`: the judge counts rows, and would take them for lost ones.

## What to know when judging

A plain `CREATE INDEX` lets reads go on and blocks every write to the table until the index is built. No write fails and no
data changes, so what is wrong with it only shows in how long a write waits.
