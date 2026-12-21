# Certificate CA version

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the authorities, their own
certificates and keys, the certificates they issued, and the migration that lets an authority renew its certificate, so that
every issued certificate has to name the version it was signed with.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at these commits:

- `a0490d0fdee27826ef111003a2e6433ef43f3ba6`, just before the migration: the schemas and the writes in `oldWriters`.
- `856c2423be0e83a7dd33c1f98825ef086530df38`, which shipped the migration `20240802181855_ca-cert-version.ts`: the writes in
  `newWriters`.
- `1295b68d80983b5c9f3e65bc491c51c3f32a7f3b`, which corrected the migration once more: the version of it used here.

The migration was changed before it was released: its first version, at `587a4a1120bbe425d0e985db596ffbc88091ad5f`, kept a
number on the authority. The one that shipped keeps the id of the active certificate there, with a foreign key, drops the unique
constraints that allowed an authority one certificate and one key, and has every issued certificate name its authority's
certificate.

## What was adapted

- `migrations/20240802181855_ca-cert-version.ts` is rewritten to run while the app writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `renewCaCert` makes the certificate it has just created the active one. A writer does not know that id, so
  `activate-authority-certificate` names the authority's seeded certificate.

## What the rewrite changed

Upstream's migration did everything in one transaction. It locked the four tables one after the other, deadlocked with
certificates being issued (40P01) and rolled back. That left the unique constraints in place and the new columns missing, so
the next release failed with 23505 and 42703. While it ran, it blocked every write for seconds. The rewrite delivers the same
columns, foreign keys (with the same names), `NOT NULL`s and dropped unique constraints, in steps that each commit on their own
(`online.ts` holds the shared parts):

- Each column is added nullable, which reads no row, together with the triggers that fill it from the old shape. A trigger
  only fills a value that a write left out, so the next release's own values are kept:
  - `sync_certificate_authority_certs_to_version` gives a new authority certificate version 1;
  - `sync_certificate_authority_certs_to_casecretid` gives it its authority's key;
  - `sync_certificate_authority_certs_to_activecacertid` makes an authority's first certificate its active one;
  - `sync_certificates_to_cacertid` gives an issued certificate its authority's active certificate, else its newest.
- Existing rows get the same values in batches of 1,000 by id (`fill`). `runBackfill` walks an integer key, and these tables
  have only a uuid.
- The foreign keys are added `NOT VALID` and validated afterwards. `version`, `caSecretId` and `caCertId` become `NOT NULL` through a
  `NOT VALID` check that is validated, so `SET NOT NULL` does not read the rows either.
- `caId` gets a plain index on the certificates and on the keys of the authorities, built concurrently, before the unique
  constraints that were its only index are dropped.
- A step that needs a strong lock waits 100 ms for it, lets the queued writes through and tries again (`briefly` from
  `../certificates/online.ts`).
- It can run again after an interruption at any point: columns, keys and indexes are only added when missing, a key or check
  left `NOT VALID` is validated, and a fill only touches rows that are still NULL.
- `down` drops the triggers and the foreign keys and makes the columns nullable again. It keeps the columns and their values,
  and the indexes. As upstream's `down`, it does not bring back the unique constraints.

`caSecretId` is `NOT NULL` once the migration ends, as upstream's is. A first round left it nullable, and the re-rehearsal
sent that back. The cost: the running release stores a new root authority's certificate before its key, in one transaction
(`createCa`). After the migration that insert finds no key, so it fails with 23502 until the next release, which stores the
key first, replaces it. Importing a certificate for an authority that already has its key, the only certificate write in
`writers.ts`, keeps working.

`contract/20240802181856_drop-ca-cert-syncs.ts` drops the triggers. Nothing runs it: a person signs it and runs it once the
running release is gone. Its `down` brings the triggers back and fills again.

## What is this project's own

Everything else. `migrations/20240802000000_base.ts` creates the four tables with every column, default, constraint and index
that upstream's migrations give them up to this one. Projects have only an id. The name of the table of keys is taken from the
names of its constraints in later migrations.

Before the migration an authority can have one certificate and one key. A write of either therefore needs an authority that has
none yet, so the seed has 50,000 that wait for their certificate and 50,000 that wait for their key too. That is far more than
a real installation has. Upstream creates an authority and its key in one transaction, so the second kind is never seen there.
A rehearsal in which the running release writes for more than four minutes before the unique constraints are gone would use them
up, and then fail with 23505.

## What is left out

- The deletes of authorities and certificates: the judge counts rows, and would take them for lost ones.
- The revocation lists of the authorities (`certificate_authority_crl`), which the migration does not touch.
- The second half of `importCertToCa`, which activates the authority: `enable-authority` is an update of the same table.
- `signCertFromCa`, new in the next release, which issues a certificate for a request made elsewhere.

## What to know when judging

What follows describes upstream's migration, which the rewrite replaces.

After the migration the running release can neither issue a certificate nor import one for an authority: both lack a column that
is NOT NULL by then, and fail with 23502.

Everything runs in one transaction that locks one table after the other, `certificate_authorities` first and `certificates`
last. A certificate being issued takes these two in the opposite order, so Postgres may end either side with 40P01.

The last update looks up the certificate of the authority for every issued certificate. By then the migration has dropped the
unique constraint on `caId`, and with it the only index for that lookup.

A rewrite can fill `caCertId` and `caSecretId` with triggers, because an authority has its key before its certificate is imported.
**This is not true for a new root authority**: there the running release stores the certificate first and the key after it, in
one transaction (`createCa`). The next release turned the two around. No single write can show this, so the judge does not see it.
