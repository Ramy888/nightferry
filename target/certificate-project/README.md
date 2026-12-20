# Certificate project

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table, and the
migration that ties a certificate to its project directly, so that one can exist without an authority here.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `80cecbb937c494aaebaf65c2a220e1e40113f4b6`, just before the migration: the schema and the writes in `oldWriters`.
- `d483e70748a28faaacd02e45613d1010e442c90a`, which has the migration `20250429203304_certificates-ca-relation-removal.ts`:
  the writes in `newWriters`.

## What was adapted

- `migrations/20250429203304_certificates-ca-relation-removal.ts` is rewritten to run while the app writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## What the rewrite changed

Upstream's migration made `projectId` required while the running release still issued certificates without one, so
those inserts failed with 23502. It also added the column, its foreign key and `NOT NULL` under one lock that blocked every
write to `certificates` for seconds. The rewrite delivers the same column (`varchar(255) NOT NULL`), the same foreign key under
the same name, and nullable `caId` and `caCertId`, in steps that commit on their own:

- `projectId` is added nullable, without reading a row, together with a trigger. Whenever a write sets `caId`, the
  trigger gives the certificate its authority's project, so the running release's inserts get a project and the two shapes
  agree. A certificate written with neither an authority nor a project gets the default project. Revoking does not set
  `caId`, so it does not fire the trigger.
- Existing certificates get their project in batches of 1,000 by id (`copyProjects` in `online.ts`): their authority's,
  else the default project. `runBackfill` walks an integer key, and the table has only a uuid.
- Projects mark none as the default, so the default project is the first project by id. A certificate without an authority
  has no other link to a project. With no project at all, such a certificate keeps no project and `projectId` stays
  nullable instead of failing with 23502.
- The foreign key is added `NOT VALID` and validated afterwards. `NOT NULL` comes from a `NOT VALID` check that is validated,
  so `SET NOT NULL` does not read the rows either. The trigger fills in the project before Postgres checks it.
- A step that needs a strong lock waits 100 ms for it, lets the queued writes through and tries again (`briefly` from
  `../certificates/online.ts`).
- It can run again after an interruption at any point: a key or check that was left `NOT VALID` is validated; the key is
  only added when missing, and always validated.
- `down` drops the trigger and the foreign key, and makes `projectId` nullable again. It keeps the column and its values,
  because certificates the next release imported have no other link to a project.

`contract/20250429203305_drop-certificate-project-sync.ts` drops the trigger. Nothing runs it: a person signs it and runs it
once no running release issues a certificate without its project. Its `down` brings the trigger back and copies projects again.

## What is this project's own

Everything else. `migrations/20250429000000_base.ts` creates `certificates` with every column of upstream's schema file. What
that file does not say could not be confirmed:

- the lengths of text columns, and what the foreign keys do on delete, which follow `../certificates`;
- indexes besides the primary key and the unique serial number, of which there are none here.

The parent tables hold only the columns that foreign keys, the migration and the writes use.

## What is left out

At the first commit `certificate-service.ts` already has an unfinished import, with a `console.log` and commented-out
columns, that creates certificates without an authority. It is not a writer here, and the seed has no such certificate:
upstream's migration finds no project for one, so a single one makes it fail with 23502. The rewrite gives such a
certificate the default project, and the tests insert one.
