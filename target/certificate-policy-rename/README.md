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

- `migrations/20260112182952_rename-certificate-template-to-certificate-policy.ts` keeps upstream's name and result, but is
  rewritten to run while the app writes; see "What changed in the migration". Upstream's own text is in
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

## What changed in the migration

Nothing is renamed or dropped. The new table and column stand beside the old ones, and triggers keep both equal:

1. `pki_certificate_policies` is created like the templates, with its own foreign key to the projects. `LIKE` copies no foreign
   key, and a repeated run adds a constraint only if `pg_constraint` does not have it.
2. Triggers on both tables repeat every insert, update and delete in the other one (`sync.ts`). Updates and deletes take turns
   through an advisory lock, held until the transaction ends, because two releases that change the same row would deadlock.
   So these writes to templates and policies run one at a time while both tables exist. The key columns of the other row are
   written only when they change, because naming them locks the row against the foreign key checks of a new profile. Renaming a
   policy does change one: at the same moment as a new profile for that policy, it can still end in a deadlock (40P01).
3. `certificatePolicyId` is added to the profiles, with a trigger that keeps it equal to `certificateTemplateId`. A write that
   changes both to different values stores the template's.
4. `runBackfill` copies the templates, then fills the profiles, in batches of 500. It needs a whole number to go by and these
   rows have a uuid, so `certificate_policies_to_copy` and `certificate_profiles_to_fill` number them. `updatedAt` stays as it was.
   Every run looks again for rows without a copy and adds them to the list, also when an earlier run was interrupted or finished.
5. The foreign key and NOT NULL are added without reading the rows under a strong lock: NOT VALID first, then VALIDATE.

Every step commits on its own and can be repeated after an interruption. A statement that needs a strong lock waits for it for
100 ms at most and then tries again (`online.ts`). `down` removes only what `up` added,
after it has given the old table and column whatever only the new ones hold.

`contract/20260201000000_drop-certificate-template-names.ts` drops the old table and column, the triggers and the lists.
Nothing runs it: a person signs it and runs it once the old release is gone. Its `down` builds the old names again from the new
ones, with the same steps as the migration but the other way round (`names.ts`). Neither the contract nor the `down` of the
migration drops anything when the names that should stay are missing.

## What to know when judging

This is about upstream's migration. The renames take no time, but from then on every write of the running release to the old names fails: 42P01 for the table,
42703 for the column. The judge also reports the old table and column as destroyed.

Both renames run in one transaction, the table of templates first. A profile being created holds a lock on the profiles while
its foreign key waits for the templates, so Postgres may end either side with 40P01.

A view under the new name does not solve it: the judge wants a table there, as upstream leaves one. A safe rewrite adds the
new table and column beside the old ones, keeps both sides equal with triggers in both directions, and copies the old rows in
batches. Dropping the old names is for a later release.
