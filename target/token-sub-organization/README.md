# Token sub-organization

A slice of the machine identities from [Infisical](https://github.com/Infisical/infisical): the access tokens, which every
login writes to, and the migration that ties a token to the sub-organization it was issued for.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `327ebfeb34d899d3c9db97b9166eb14c0a8c4474`, just before the migration: the schema and the writes in `oldWriters`.
- `54a6ed4f201fa004b0e17b20522b58e2df146d26`, which has the migration
  `20251127192155_adds-sub-organization-id-to-identity-access-tokens.ts`: the writes in `newWriters`.

## What was adapted

- `migrations/20251127192155_adds-sub-organization-id-to-identity-access-tokens.ts` is upstream's word for word, apart from
  its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. The renewal and the
  revocation are those of `../token-auth-method`, whose SQL has not changed.

## What is this project's own

Everything else. `migrations/20251127000000_base.ts` adds to the tables of `../token-auth-method` what upstream's schema file
has since. What could not be confirmed:

- what `../token-auth-method/README.md` says about `identity_access_tokens`, and the name of the table of organizations;
- how `scopeOrgId` came and went. The schema file and the login have it at the first commit and not at the second, yet this
  migration does not drop it. It stays here, without a foreign key, because the running release writes it.

## What is left out

- The job that deletes expired tokens (`removeExpiredTokens`): the judge counts rows, and would take them for lost ones.
- The other writes of a login, to the client secret and the membership, which are in other tables.

## What to know when judging

The foreign key is added in the transaction that adds its column, which is still empty. Postgres checks every row all the same,
and until it is done nobody can log in, renew a token or even read one. How long that takes grows with the table: with 1,000,000
rows on a laptop it was 80 ms, under the judge's bound of 250 ms, so the judge called the original safe there.
