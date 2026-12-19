# Certificate project

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table, and the
migration that ties a certificate to its project directly, so that one can exist without an authority here.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `80cecbb937c494aaebaf65c2a220e1e40113f4b6`, just before the migration: the schema and the writes in `oldWriters`.
- `d483e70748a28faaacd02e45613d1010e442c90a`, which has the migration `20250429203304_certificates-ca-relation-removal.ts`:
  the writes in `newWriters`.

## What was adapted

- `migrations/20250429203304_certificates-ca-relation-removal.ts` is rewritten to run under traffic; see below. Upstream's own
  text is kept in `test/judge/originals/certificate-project/`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## How the migration runs under traffic

Upstream's version held the strongest lock on `certificates` while it filled the new column, and left a column that the running
release does not fill. The rewrite ends in the same schema, plus one trigger, in two migrations without a surrounding
transaction:

1. `20250429203304_certificates-ca-relation-removal.ts` adds `projectId` as nullable, adds the trigger, adds the foreign key
   as `NOT VALID`, fills old rows in batches of 1000, validates the key, and makes `caId` and `caCertId` nullable.
2. `20250429203305_certificates-require-project.ts` makes `projectId` required. A check that is validated first spares
   `SET NOT NULL` its scan. It stops, before it changes anything, if a certificate has no project.

The trigger `trg_certificate_sync_project_id` gives a certificate the project of its authority when it is created, and when its
`caId` changes. One without an authority keeps the project it was sent with. The trigger must stay for as long as a release
runs that does not send `projectId`.

`online.ts` runs each step in a short transaction. A step that takes a strong lock waits for it 100 ms at a time, and tries
again for about six minutes, so writes do not queue behind it.

The batches do not use `runBackfill`: it needs a key of integers, and the only key here is a uuid. They follow the primary
key and skip rows that have a project, so a run after an interruption only does what is left. If the process was killed, Knex's
own lock has to be released first, with `knex migrate:unlock`.

Rolling back drops `projectId`, and with it the project of every imported certificate.

## What is this project's own

Everything else. `migrations/20250429000000_base.ts` creates `certificates` with every column of upstream's schema file. What
that file does not say could not be confirmed:

- the lengths of text columns, and what the foreign keys do on delete, which follow `../certificates`;
- indexes besides the primary key and the unique serial number, of which there are none here.

The parent tables hold only the columns that foreign keys, the migration and the writes use.

## What is left out

At the first commit `certificate-service.ts` already has an unfinished import, with a `console.log` and commented-out
columns, that creates certificates without an authority. It is not a writer here, and the seed has no such certificate:
upstream's migration finds no project for one, so a single one makes it fail with 23502. The rewrite stops at its second
migration and says how many there are.
