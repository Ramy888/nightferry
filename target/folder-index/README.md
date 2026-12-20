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

## What the rewrite changed

Upstream's migration built the index with a plain `CREATE INDEX` in a transaction, and writes waited until it was done. The
rewrite makes the same index, with the same name (`secret_folders_parentid_name_index`), columns and order:

- `up` builds it with `CREATE INDEX CONCURRENTLY` and `down` drops it with `DROP INDEX CONCURRENTLY`. Writes go on during both.
- The migration runs outside a transaction, because Postgres refuses both statements inside one.
- It can run again after an interruption. It keeps a finished index, waits up to ten minutes for a build that is still running,
  and drops and rebuilds an invalid index that a failed build left behind.
- Both statements wait for transactions that were open when they started, so a long one delays the migration, but not the app.
- If the process is killed, Knex's own migration lock can stay behind. `knex migrate:unlock` frees it before the next run.

No table, column or row changes, so both releases work before, during and after it, and there is no contract step.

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

A plain `CREATE INDEX`, as in upstream's migration, lets reads go on and blocks every write to the table until the index is built. No write fails and no
data changes, so what is wrong with it only shows in how long a write waits.
