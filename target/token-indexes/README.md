# Token indexes

A slice of the machine identities from [Infisical](https://github.com/Infisical/infisical): the access tokens, which every
login adds to, and the migration that indexes them by identity and by client secret.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `69ece1f3e3e631f56e98908f74f44eeb25607780`, just before the migration: the schema and the writes in `oldWriters`.
- `4164b2f32a67a202ecc1cb87f272ea064c881e55`, which shipped the migration `20250710022434_add-index-for-access-token.ts`. It
  changes no write, so `newWriters` are the same.

**The migration that shipped blocks writes, and its first version did not.** That one, at
`8719e3e75e19683282e891d798cff7255255aa1d`, built both indexes with `CREATE INDEX CONCURRENTLY`, outside a transaction. Before
the release upstream took that out ("misc: remove concurrently for index creations") and gave the indexes other names. Real
installations ran the version without it, so that is the one rehearsed here.

## What was adapted

- `migrations/20250710022434_add-index-for-access-token.ts` is upstream's word for word, apart from its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. The renewal and the
  revocation are those of `../token-auth-method`, whose SQL has not changed.

## What is this project's own

Everything else. `migrations/20250710000000_base.ts` adds to the tables of `../token-auth-method` the two columns that came
since, and makes the client secret's id as long as upstream's earlier migrations have it. Those migrations also confirm the
other types, the foreign keys with what they do on delete, and that the primary key is the only index. They were read from
the files, not from a database.

What could not be confirmed: the names of the parent tables and the values of `authMethod`, which upstream takes from enums.
The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

- The job that deletes expired tokens (`removeExpiredTokens`): the judge counts rows, and would take them for lost ones.
- The logins of the other auth methods, whose services are not among the sources. The seed has tokens of one, without a secret.
- The write of a login to the client secret, which is in another table.

## What to know when judging

A plain `CREATE INDEX` lets reads go on and blocks every write to the table. Both indexes are built in one transaction, so no
login, renewal or revocation gets through from the start of the first build until the end of the second. No write fails and no
data changes: what is wrong with it only shows in how long a write waits. The migration also raises `statement_timeout` to 30
minutes, so the database's own limit does not cut a long build short.

A rewrite can go back to `CREATE INDEX CONCURRENTLY`, outside a transaction. Its weak spot is a build that is cut short: it
leaves an invalid index, which `IF NOT EXISTS` takes for a finished one when the migration runs again.
