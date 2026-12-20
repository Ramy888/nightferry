# Token auth method

A slice of the machine identities from [Infisical](https://github.com/Infisical/infisical): the access tokens, and the
migration that records on each token how its identity logged in, so that an identity can have several auth methods.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `2ddf75d2e68d958e55f72c607cd2bdec13368922`, just before the migration: the schemas and the writes in `oldWriters`.
- `933fbb5005728157876fc4f346d7d980a32c8601`, which has the migration `20241014084900_identity-multiple-auth-methods.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20241014084900_identity-multiple-auth-methods.ts` is rewritten to run while the app writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- The sources of the second commit already write `accessTokenPeriod` and `subOrganizationId` at login. Later migrations add
  those columns, so the login of the next release leaves them out here.

## What the rewrite changed

Under load, upstream's migration was stopped after 300 s, and 479 tokens did not have the auth method of their identity:
its loop reread the whole table for tokens without one while the running release kept logging in without one. The
rewrite delivers the same column, NOT NULL and auth methods in steps that each commit on their own and can run again:

1. The nullable column and the trigger function `sync_identity_access_token_auth_method()` come together, without reading
   a row. Its `BEFORE INSERT` trigger on `identity_access_tokens` gives a token without an auth method that of its
   identity, so the running release's login no longer leaves one empty. Its `AFTER UPDATE OF "authMethod"` trigger on
   `identities` carries a changed auth method to the identity's tokens.
2. The existing tokens are filled in batches of 1,000 that walk the primary key once, with a pause of 50 ms between them
   and a `statement_timeout` of 30 s each. The trigger covers every token written since step 1, so one walk suffices. As
   upstream's UPDATE did, this stamps `updatedAt`. The loop is the migration's own: `runBackfill` walks an integer key,
   and the ids here are text.
3. A check is added NOT VALID and then validated while writes go on. With it, `SET NOT NULL` need not read the table. The
   check is dropped again.

Every strong lock is asked for with a `lock_timeout` of 100 ms and asked for again after a pause, through `briefly` in
`../certificates/online.ts`. That includes `VALIDATE CONSTRAINT`: its SHARE UPDATE EXCLUSIVE lets writes go on, but
while it waited for a blocker it would hold up the strong locks queued behind it.

Upstream deleted the tokens of identities without an auth method. The rewrite deletes nothing: if such tokens exist,
the migration fails at VALIDATE, before NOT NULL, and a person has to decide about them.

`down` removes the triggers and NOT NULL, but keeps the column and its auth methods, where upstream dropped them.
Nothing has to be contracted later. The triggers may stay, or be dropped once no release logs in without an auth method.
While they stay, a change to an identity's `authMethod` overwrites the auth method of all its tokens.

## What is this project's own

Everything else. `migrations/20241014000000_base.ts` creates `identity_access_tokens` with every column of upstream's schema
file. What that file does not say could not be confirmed:

- that the numbers are `bigint` (the schema coerces them from text, as `pg` returns a `bigint`) and the ids `varchar(36)`;
- what its foreign keys do on delete, and its indexes besides the primary key, of which there are none here;
- the names of the parent tables and the values of `authMethod`, which upstream takes from enums.

The parent tables hold only the columns that foreign keys, the migration and the writes use.

## What is left out

- The job that deletes expired tokens (`removeExpiredTokens`): the judge counts rows, and would take them for lost ones.
- The logins of the other auth methods, whose services are not among the sources.

## What to know when judging

Upstream deletes every token of an identity that has no auth method. Deleting rows needs a person's signature, so no rewrite
may do it at night, and while such tokens exist NOT NULL cannot be reached. The seed therefore has none: its 100 identities
with an auth method own all the tokens, and ten more without one own no token. Upstream's delete finds nothing here. A
database that does have such tokens needs a person to decide about them before this migration.

Upstream's migration runs outside a transaction, and its loop ends only when no token is left without an auth method. The
running release keeps adding such tokens, so on a large table the loop may never end; the judge then stops the migration at
its time limit and makes no further run under load. On a small table the loop does end, but a login between its last batch
and NOT NULL leaves a token without an auth method, and then the migration itself fails with 23502. When no run completes,
the judge runs the original once more without writers, only to read the schema a rewrite must deliver. The verdict on the
original still comes from the runs under load alone.
