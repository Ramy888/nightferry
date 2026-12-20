# Folder index

A slice of the secret manager from [Infisical](https://github.com/Infisical/infisical): the folders that secrets are kept in,
and the migration that adds an index to find a folder by its parent and name.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `8de7261c9aa29af638722b86bc29b1c188d3d5df`, just before the migration: the schema and the writes in `oldWriters`.
- `003f2b003dfccd832cda6e3efb5fdacbc80551ee`, which has the migration `20250319134021_recursive-folder-index.ts`. It changes
  how folders are read and no write, so `newWriters` are the same.

## What was adapted

- `migrations/20250319134021_recursive-folder-index.ts` is upstream's word for word, apart from its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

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
