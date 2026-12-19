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

Behaviour, names, SQL and comments are upstream's. Only what it takes to run here changed:

- Imports point at local files with their `.ts` extension, and type-only imports use `import type`.
- Enums became `as const` objects with a type of the same name.
- `src/schema.ts` holds the table names, the two generated row types and zod schemas, and the `Tables` entries Knex
  needs for them. `src/support.ts` holds the smallest equivalents of `DatabaseError` and the database client with its
  `replicaNode()`.
- `src/knex.ts` keeps only the operations of `ormify` that the DALs use, and `buildFindFilter` without `$complex`.
- `src/api-enrollment-config-dal.ts` leaves out `findProfilesForAutoRenewal`: it selects `autoRenewDays` from the
  certificate profile table, which has no such column, so it cannot run.
- `src/certificate-profile-dal.ts` has only `findById` and `findByIdWithConfigs`, reduced to the certificate authority
  and API config joins.
- `src/certificate-profile-service.ts` has only what turns a profile's `apiConfig` into the DAL calls of
  `createProfile` and `updateProfile`; `src/certificate-profile-schemas.ts` has the zod schema for `apiConfig`.
- `src/certificate-profile-types.ts` and `src/enrollment-config-types.ts` hold the types those use.
- `migrations/20251021112356_add-certificate-auto-renewal.ts` is rewritten to run under traffic, see below.
- The types, schemas, DALs and service code use `renewBeforeDays` where the first commit has `autoRenewDays`, and the
  certificate row type has the six renewal columns, as at the second commit. `apiConfig` still allows 1 to 365 days.

`migrations/20251020000000_base.ts`, `migrate.ts`, `ids.ts`, `seed.ts`, `writers.ts` and `target.ts` are this project's,
not upstream's. The base creates the tables as they stand just before the upstream migration: every column, constraint and
index of `certificates` and `pki_api_enrollment_configs`, and only the columns the slice and its foreign keys use in
the parent tables. `migrate.ts` runs the migrations with Knex through `../migrate.ts`, `seed.ts` fills the tables, and
`writers.ts` lists the writes the app issues at the first commit: issuing and revoking a certificate, and creating and
updating an API enrollment config. It also lists, as `nextCertificateWriters`, the same writes at the second commit and
the one that sets a certificate's renewal. `target.ts` tells the judge (`src/judge/`) which migration to judge and how.

Everything else in Infisical is left out.

## The auto-renewal migration

Upstream renames `pki_api_enrollment_configs.autoRenewDays` to `renewBeforeDays`, which breaks the running release, and
builds indexes and foreign keys on `certificates` while holding a lock that blocks every write. The rewrite delivers the
same columns, indexes and foreign keys, under the same names, next to the old column:

1. It adds `renewBeforeDays` to the configs and a trigger, `sync_renew_before_days`, that copies whichever of the two
   columns a release writes to the other.
2. It fills `renewBeforeDays` for the existing configs in batches, without changing their `updatedAt`. While this runs, a
   save that changes nothing in a config not filled yet can leave its `updatedAt` as it was too.
3. It adds the six nullable columns to `certificates`, builds the three indexes `CONCURRENTLY`, and adds the two foreign
   keys as `NOT VALID` before it validates them.

A statement that needs a strong lock waits at most 100 ms for it and is tried up to 50 times, so writes do not queue
behind it. The migration runs outside a transaction; when it fails or is interrupted, run it again. If the process was
killed, Knex's own migration lock has to be released first (`knex migrate:unlock`).

Rolling back drops nothing: the old release works with the new columns, and they may hold data.

The order of a deployment:

1. Run the migration. The running release goes on writing `autoRenewDays`.
2. Deploy the code in `src/`, which needs `renewBeforeDays` to exist. Both releases may run together.
3. Once the old release is gone for good, a person signs and runs `contract/20251121000000_drop-auto-renew-days.ts`. It
   drops the trigger and `autoRenewDays`, which cannot be undone. Nothing runs it automatically.
