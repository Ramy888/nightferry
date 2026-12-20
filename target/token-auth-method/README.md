# Token auth method

A slice of the machine identities from [Infisical](https://github.com/Infisical/infisical): the access tokens, and the
migration that records on each token how its identity logged in, so that an identity can have several auth methods.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `2ddf75d2e68d958e55f72c607cd2bdec13368922`, just before the migration: the schemas and the writes in `oldWriters`.
- `933fbb5005728157876fc4f346d7d980a32c8601`, which has the migration `20241014084900_identity-multiple-auth-methods.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20241014084900_identity-multiple-auth-methods.ts` is upstream's word for word, apart from its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- The sources of the second commit already write `accessTokenPeriod` and `subOrganizationId` at login. Later migrations add
  those columns, so the login of the next release leaves them out here.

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
