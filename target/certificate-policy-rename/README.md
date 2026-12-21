# Certificate policy rename

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificate templates, the
profiles that use them, and the migration that renames templates to policies.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `b316943ffc1afe6c0f3b6809eb3a5e9e6350bd65`, just before the migration: the schemas and the writes in `oldWriters`.
- `a20c05a94ec1a71e73703a5e4ace7d87225854f3`, which shipped the migration
  `20260112182952_rename-certificate-template-to-certificate-policy.ts`: the writes in `newWriters`.

The migration was changed before it was released: its first version, at `c3e2973163e5d23b2fb8ae0a83582806e3cc8f4e`, also renamed
`certificateTemplateId` in `certificates`. The one that shipped leaves `certificates` alone.

## What was adapted

- `migrations/20260112182952_rename-certificate-template-to-certificate-policy.ts` was upstream's word for word, apart from
  its imports. It has since been rewritten to run while both releases write; see below. Upstream's version is kept in
  `test/judge/originals/certificate-policy-rename/`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `updateTemplateV2` and `updateProfile` store whatever fields the caller changed. `update-policy` changes two, and
  `update-profile` the description and the template, which the service checks and stores like any other field.
- A new profile gets an API configuration from the seed, where upstream creates one in the same transaction.

## What is this project's own

Everything else. `migrations/20260112000000_base.ts` creates both tables with every column, default, constraint and index that
upstream's migrations give them up to this one. The parent tables hold only the columns that foreign keys and the writes use.
What could not be confirmed:

- the names of the tables for EST and ACME configurations, which follow the one for API configurations;
- the values inside the JSON columns, such as `digital_signature`, which upstream takes from constants.

The seed has 100,000 templates instead of a million certificates, because people write them one by one.

## What is left out

The deletes of templates and profiles: the judge counts rows, and would take them for lost ones.

## What to know when judging

The renames take no time, but from then on every write of the running release to the old names fails: 42P01 for the table,
42703 for the column. The judge also reports the old table and column as destroyed.

Both renames run in one transaction, the table of templates first. A profile being created holds a lock on the profiles while
its foreign key waits for the templates, so Postgres may end either side with 40P01.

## The rewrite

The migration renames and drops nothing. With the helpers in `online.ts`, each step in a short transaction of its own that
waits at most 100 ms for a lock and then tries again, it:

1. creates `pki_certificate_policies` like `pki_certificate_templates_v2` (columns, defaults, keys, the project's foreign
   key and the `updatedAt` trigger), with triggers that write every insert, update and delete of either table through to
   the other. Updates and deletes of either table first take one advisory lock, because a release updating a policy
   through one table and the other release updating it through the other would otherwise deadlock;
2. copies the templates in batches of 1,000 by id;
3. adds `certificatePolicyId` to the profiles, nullable, with a trigger that keeps it equal to `certificateTemplateId`
   whichever of the two a release writes (the new one wins when a write changes both);
4. copies the links in batches, keeping `updatedAt`;
5. adds the foreign key to the policies NOT VALID and validates it, then makes the column NOT NULL through a validated
   check.

The write-through never takes FOR UPDATE on a twin that exists. A profile being created or updated holds FOR KEY SHARE
on the policy in both tables for its two foreign keys. In round 1 the trigger upserted the twin, and Postgres locks a row
FOR UPDATE for an upsert, or for any update that writes a column of a unique index, even with the value unchanged. So a
policy update waited for the profile, and a profile of the next release could deadlock (40P01). Now the trigger writes the
key columns (`name`, `projectId`) only when they changed, and the other columns with a plain UPDATE where they differ,
which takes only FOR NO KEY UPDATE. It upserts only a row that the copy has not committed yet.

Every step can run again after an interruption. `down` drops only what `up` added: the triggers kept the old table and
column complete. `contract/20260112182953_drop-certificate-template.ts` drops the old table, the old column and the
triggers once no running release writes them; a person signs and runs it. Its `down` builds the old shape again.

`runBackfill` is not used, because it walks an integer key and both tables have only a uuid. No index is built
concurrently: the new table's indexes come with it while it is empty.

## Why

A view under the new name does not solve it: the judge wants a table there, as upstream leaves one. A safe rewrite adds the
new table and column beside the old ones, keeps both sides equal with triggers in both directions, and copies the old rows in
batches. Dropping the old names is for a later release.
