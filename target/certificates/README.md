# Certificates

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table,
the settings that control automatic renewal, and the migration that added renewal. It is the second app Nightferry
rehearses migrations for.

This is third-party code under the MIT licence (see `LICENSE`), not written in this project. It comes from
Infisical outside any `ee/` folder, at two commits:

- `7224ff9ece87323991a80fd1ac87bc93f2281ebb`, just before the migration: the DALs, schemas, types and service code
  in `src/`.
- `0ba6b5e86b9d0d8afe89b2ac391f2e9cfcf566b5`, which has the migration `20251021112356_add-certificate-auto-renewal.ts`.

## What was adapted

Behaviour, names, SQL and comments are upstream's. Only what it takes to run here changed, and one
spelling that SonarQube asks for:

- Imports point at local files with their `.ts` extension, and type-only imports use `import type`.
- Enums became `as const` objects with a type of the same name.
- `src/schema.ts` holds the table names, the two generated row types and zod schemas, and the `Tables` entries Knex
  needs for them. `src/support.ts` holds the smallest equivalents of `DatabaseError` and the database client with its
  `replicaNode()`.
- `src/knex.ts` keeps only the operations of `ormify` that the DALs use, and `buildFindFilter` without `$complex`.
- `src/api-enrollment-config-dal.ts` leaves out `findProfilesForAutoRenewal`: it selects `autoRenewDays` from the
  certificate profile table, which has no such column, so it cannot run.
- `src/api-enrollment-config-dal.ts` and `src/certificate-dal.ts` call `Number.parseInt` where upstream calls the global
  `parseInt`, which is the same function.
- `src/certificate-profile-dal.ts` has only `findById` and `findByIdWithConfigs`, reduced to the certificate authority
  and API config joins.
- `src/certificate-profile-service.ts` has only what turns a profile's `apiConfig` into the DAL calls of
  `createProfile` and `updateProfile`; `src/certificate-profile-schemas.ts` has the zod schema for `apiConfig`.
- `src/certificate-profile-types.ts` and `src/enrollment-config-types.ts` hold the types those use.
- `migrations/20251021112356_add-certificate-auto-renewal.ts` is upstream's, with the imports above.

`migrations/20251020000000_base.ts`, `migrate.ts`, `ids.ts`, `seed.ts`, `writers.ts` and `target.ts` are this project's,
not upstream's. The base creates the tables as they stand just before the upstream migration: every column, constraint and
index of `certificates` and `pki_api_enrollment_configs`, and only the columns the slice and its foreign keys use in
the parent tables. `migrate.ts` runs the migrations with Knex through `../migrate.ts`, `seed.ts` fills the tables, and
`writers.ts` lists the writes the app issues at the first commit: issuing and revoking a certificate, and creating and
updating an API enrollment config. It also lists, as `nextCertificateWriters`, the same writes at the second commit and
the one that sets a certificate's renewal. `target.ts` tells the judge (`src/judge/`) which migration to judge and how.

Everything else in Infisical is left out.
