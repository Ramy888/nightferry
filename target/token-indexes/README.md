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

- `migrations/20250710022434_add-index-for-access-token.ts` was upstream's word for word, apart from its imports. It has
  since been rewritten so that it can run while the app is serving traffic (see below). Upstream's version is kept in
  `test/judge/originals/token-indexes`.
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

Under load, `login` waited 513 ms (median of 3 runs) on the SHARE lock of upstream's build.

## The rewrite

The migration exports `config = { transaction: false }` and builds both indexes with `CREATE INDEX CONCURRENTLY IF NOT
EXISTS` through `ensureIndex`, one after the other, with upstream's names, table and columns. `down` drops them with `DROP
INDEX CONCURRENTLY IF EXISTS`, as upstream drops them unconditionally. Both take only SHARE UPDATE EXCLUSIVE, which lets
logins, renewals and revocations go on.

- Each direction runs on one connection it takes from the pool and gives back at the end. It saves that session's
  `statement_timeout`, raises it to 30 minutes as upstream does, and puts it back afterwards, also when it fails. Nothing
  outside the session changes.
- A valid index that is already there is kept. One that an interrupted run left invalid is dropped and built again, so the
  migration can run again after an interruption. An index of the same name with another definition makes it fail rather
  than be taken for its own.
- If a build of the same index is already in progress, `ensureIndex` waits up to 10 minutes for it, then fails
  rather than start a second build. The migration itself does nothing else about such a build.
- No lock_timeout is set: a build that timed out would only leave an invalid index behind, and the locks it waits for do
  not block writes.
- `test/target/token-indexes-online.test.ts` checks that the indexes match upstream's, that the running release keeps
  writing under a 250 ms lock_timeout while a build waits for an open transaction, that an interrupted run can run again,
  that the session's `statement_timeout` is raised for the builds and restored, and that `down` can be repeated.
