# Certificates

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table,
the settings that control automatic renewal, and the migration that adds renewal. It is the second app Nightferry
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
- `migrations/20251021112356_add-certificate-auto-renewal.ts` is rewritten to run while the app writes; see below.
- The API config's `autoRenewDays` is `renewBeforeDays` in `src/`, and the certificate's row type has the renewal columns,
  as in the next release. The limit stays at 365 days, where upstream's next release allows 30: configs with more exist.

## What the rewrite changed

Upstream's migration renamed `autoRenewDays`, which broke the running release, and built its indexes and foreign keys in
one transaction, which blocked every write. The rewrite delivers the same columns, indexes and foreign keys, under the same
names, in steps that commit on their own:

- `renewBeforeDays` is added beside `autoRenewDays`. A trigger carries a write to either column over to the other, so both
  releases can run together, and the existing days are copied in batches of 1,000 without changing `updatedAt`.
- The batches are this project's own loop in `online.ts`. `runBackfill` walks an integer key, and the table has only a uuid.
- The columns of `certificates` are added without reading a row. The indexes are built `CONCURRENTLY`, and the foreign keys
  are added `NOT VALID` and validated afterwards.
- A step that needs a strong lock waits 100 ms for it, lets the queued writes through and tries again, up to 150 times.
- It can run again after an interruption at any point: an invalid index is rebuilt, and a foreign key that was left
  `NOT VALID` is validated. If the process is killed, Knex's own migration lock can stay behind;
  `knex migrate:unlock` frees it.
- `down` removes what `up` added. `autoRenewDays` has the current days then, but the renewal data of certificates is lost.

`contract/20251021112357_drop-auto-renew-days.ts` drops `autoRenewDays` and the trigger. Nothing runs it: a person signs it
and runs it once no release uses the old column. After that, its own `down` has to run before the migration's `down`.
That `down` brings back the column, the trigger and the days in one transaction, so nobody reads the column without its
days. It blocks reads and writes of `pki_api_enrollment_configs` until every row is copied, so run it at a quiet time.

The next release's API takes `renewBeforeDays`. Its schema ignores an `autoRenewDays` that a client still sends, so clients
have to move with it.

`migrations/20251020000000_base.ts`, `migrate.ts`, `ids.ts`, `seed.ts`, `writers.ts`, `target.ts`, `online.ts` and
`contract/` are this project's, not upstream's. The base creates the tables as they stand just before the upstream migration: every column, constraint and
index of `certificates` and `pki_api_enrollment_configs`, and only the columns the slice and its foreign keys use in
the parent tables. `migrate.ts` runs the migrations with Knex through `../migrate.ts`, `seed.ts` fills the tables, and
`writers.ts` lists the writes the app issues at the first commit: issuing and revoking a certificate, and creating and
updating an API enrollment config. It also lists, as `nextCertificateWriters`, the same writes at the second commit and
the one that sets a certificate's renewal. `target.ts` tells the judge (`src/judge/`) which migration to judge and how.

Everything else in Infisical is left out.
