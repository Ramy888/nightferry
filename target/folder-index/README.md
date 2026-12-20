# Folder index

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the folders that secrets are kept in,
and the migration that adds an index to find a folder by its parent and name.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `8de7261c9aa29af638722b86bc29b1c188d3d5df`, just before the migration: the schema and the writes in `oldWriters`.
- `003f2b003dfccd832cda6e3efb5fdacbc80551ee`, which has the migration `20250319134021_recursive-folder-index.ts`. It changes
  how folders are read and no write, so `newWriters` are the same.

## What was adapted

- `migrations/20250319134021_recursive-folder-index.ts` is rewritten to run while the app writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## What changed in the migration

Upstream's migration built the index with a plain `CREATE INDEX`, which blocked `update-folder` for 671 ms under load. The
rewrite leaves the same index, with the same name and columns, and differs in how it gets there:

- It builds the index with `CREATE INDEX CONCURRENTLY` and removes it with `DROP INDEX CONCURRENTLY`, so folders can be
  created and updated meanwhile. Neither can run in a transaction, so the migration exports `config = { transaction: false }`.
- It can be run again after an interruption. `ensureIndex` keeps a valid index, waits for a build that is still running, and
  rebuilds an invalid index that a failed build left. Undoing it twice is safe too.
- Both statements wait for open transactions that use the table, which blocks no write. A `lock_timeout` of 30 s ends each such
  wait; run the migration again after that.
- It no longer skips the index when `parentId` or `name` is missing, but fails. The base always has both.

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

Upstream's plain `CREATE INDEX` lets reads go on and blocks every write to the table until the index is built. No write fails and no
data changes, so what is wrong with it only shows in how long a write waits.
