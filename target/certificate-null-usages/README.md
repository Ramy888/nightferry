# Certificate null usages

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table, and the
migration that takes empty elements out of the lists of extended key usages.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at these commits:

- `b8928fd568165d64b53fa071253c5ee8485ce70d`, just before the migration: the schema, `import-certificate` and
  `assign-certificate`.
- `ecd6fdc01b2cba0b414957b86e0bfe339c3f5542`, which shipped the migration
  `20260831165247_certificates-remove-null-extended-key-usages.ts`. Its certificate services are the same, so `newWriters` are
  too.
- `f3975d386f9392bc53a01e901ff186c8a726cf6e`, from a week earlier: `issue-certificate` and `revoke-certificate`, taken from
  `../certificate-order-id`. The service that issues certificates is not among the sources of the other two.

The migration was changed before it was released: its first version, at `d20e1cc840f230016de6d7ee374e75dae9ced798`, built the same
update with Knex. The one that shipped sends it as a raw statement.

## Where the empty elements come from

An import translates the identifiers of the usages into names. Until some release before this one it stored an empty element for
an identifier without a name; the sources of March 2026 still do (`importCert`). The running release drops these, so nothing
adds new ones while the migration runs.

## What was adapted

- `migrations/20260831165247_certificates-remove-null-extended-key-usages.ts` was upstream's word for word, apart from its
  imports. It is now rewritten to run while the app writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- The service assigns a certificate to an application only once. `assign-certificate` comes back to the same hundred
  certificates, with another application each time.

## What is this project's own

Everything else. `migrations/20260831000000_base.ts` takes `certificates` from `../certificate-order-id` and adds the order, and
the indexes and constraints that upstream's migrations give it up to this one. What could not be confirmed:

- the names of the tables of applications and HSM connectors;
- whether `customExtensions` was there: the migration that adds it has an earlier timestamp, but the schema files of both commits
  do not have the column, so it is left out;
- how many certificates are broken in a real installation. Here it is one in twenty, half of the imported ones.

The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

The writes that renew a certificate, and the deletes, which the judge would take for lost rows.

## What to know when judging

Upstream's update locks only the rows it changes, 50,000 of a million, but holds every lock until the last row is done. Inserts
and writes to other certificates go on; a write to a broken certificate waits. Only `assign-certificate` meets such rows.

The array column has no index, so the update reads the whole table, and every changed row also costs an entry in most of its
indexes.

## What the rewrite changed

The migration delivers the same data, without one long transaction:

- It walks the certificates in the order of their ids, 1,000 at a time, and changes only the broken ones among them. Each batch
  commits on its own, so its locks are released at once, and a pause of 50 ms follows. A million certificates take 1,000
  batches, so the pauses alone add up to 50 seconds.
- A batch waits at most 100 ms for a certificate that the app is writing to, because the rows it has already changed stay locked
  meanwhile. It then rolls back and tries again, up to 60 times before the migration fails.
- It can be run again after it stopped at any point: finished batches stay, and certificates without an empty element are
  skipped.
- It does not use `runBackfill`, which needs an integer key; the key of `certificates` is a uuid.

No column changes, so there is no trigger and no contract step.
