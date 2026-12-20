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

- The migration is rewritten so that it can run while the app writes; see below. Upstream's own, word for word apart from its
  imports, is kept in `test/judge/originals/certificate-ca-version/`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `renewCaCert` makes the certificate it has just created the active one. A writer does not know that id, so
  `activate-authority-certificate` names the authority's seeded certificate.

## The rewrite

Upstream's migration did everything in one transaction. It is now six, and each can run again after it was interrupted:

| Migration | What it does |
| --- | --- |
| `20240802181855_ca-cert-version` | Adds the four columns, empty, each in a transaction of its own |
| `20240802181856_ca-cert-version-triggers` | Fills the columns of every row the running release adds |
| `20240802181857_ca-cert-version-backfill` | Fills the rows from before, 1000 in a transaction |
| `20240802181858_ca-cert-version-many-per-authority` | Indexes `caId` anew, then drops the two unique constraints |
| `20240802181859_ca-cert-version-not-null` | Makes `version`, `caSecretId` and `caCertId` required, by way of a validated check |
| `20240802181900_ca-cert-version-foreign-keys` | Adds the three foreign keys as NOT VALID, then validates them |

`online.ts` holds what they share. A statement that takes a strong lock waits 50 ms for it at most, and is then tried again, so
that the writers queued behind it go on.

- `activeCaCertId` stays nullable, as upstream has it: an authority that waits for its certificate has none.
- A certificate the running release issues names the active certificate of its authority, or the latest one if none is active.
- `runBackfill` needs a key that is a bigint, and the ids are uuids. The backfill therefore goes through a view with a hash of the
  id, and an index on that hash. It drops both when it is done.
- For a new root authority the running release stores the certificate before its key. An empty key stands in for it until the real
  one arrives in the same transaction, and is then deleted. One that stays behind belongs to an authority that never got a key.
- `down` refuses to bring the unique constraints back once an authority has a second certificate or key.

`contract/20240802181901_ca-cert-version-drop-triggers.ts` drops the triggers. Nothing runs it: a person does, when no server of the
old release is left.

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

This is what upstream's migration does, and what the rewrite is there to avoid.

After the migration the running release can neither issue a certificate nor import one for an authority: both lack a column that
is NOT NULL by then, and fail with 23502.

Everything runs in one transaction that locks one table after the other, `certificate_authorities` first and `certificates`
last. A certificate being issued takes these two in the opposite order, so Postgres may end either side with 40P01.

The last update looks up the certificate of the authority for every issued certificate. By then the migration has dropped the
unique constraint on `caId`, and with it the only index for that lookup.

A rewrite can fill `caCertId` and `caSecretId` with triggers, because an authority has its key before its certificate is imported.
**This is not true for a new root authority**: there the running release stores the certificate first and the key after it, in
one transaction (`createCa`). The next release turned the two around. No single write can show this, so the judge does not see it;
`test/target/certificate-ca-version-steps.test.ts` does.

The running release looks for the certificate of an authority by `caId` alone. Once the next release has renewed one, it may find
either version, and no migration can change that. Renew no authority before the running release is gone.
