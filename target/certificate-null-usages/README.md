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
  imports. It is now rewritten to run while the app serves traffic; see below.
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

## The rewrite for a running app

Upstream's single update held a lock on every broken certificate until the last of a million rows was read, and kept
`assign-certificate` waiting 3.7 s. The rewrite (`online.ts`, `config = { transaction: false }`):

1. returns early if `certificates` has no `extendedKeyUsages`;
2. creates `certificate_strip_null_extended_key_usages()` and the trigger `certificate_keep_extended_key_usages_null_free`,
   `BEFORE INSERT OR UPDATE OF "extendedKeyUsages"`, which takes empty elements out of what any release writes, so nothing
   written during the cleanup is missed. It waits at most 100 ms for its lock and tries again;
3. walks the certificates by id, 2,000 at a time, each batch in a transaction of its own with a 100 ms `lock_timeout`, and
   applies `array_remove` to those with an empty element. `runBackfill` walks an integer key, and this table has only a
   uuid. A run that was interrupted goes on with the certificates that are still broken.

The schema, the column and the values end as upstream's migration leaves them; missing usages stay missing. `down` drops
the trigger and function only. `contract/20260831165248_drop-null-usages-trigger.ts`, which a person signs and runs later,
drops them too, once no release can write an empty element; its `down` only brings them back. It does not clean again:
no release that can run then writes an empty element, and rewriting every certificate would take the row locks the
rewrite avoids. Running the migration's `up` again cleans any row written meanwhile.

Creating or dropping the trigger takes SHARE ROW EXCLUSIVE on `certificates`, which blocks the app's inserts, updates and
deletes while it is held. Each of these statements therefore runs alone in its own transaction with a 100 ms
`lock_timeout`, and is retried after the queued writes went through.

## What to know when judging

The update locks only the rows it changes, 50,000 of a million, but holds every lock until the last row is done. Inserts and
writes to other certificates go on; a write to a broken certificate waits. Only `assign-certificate` meets such rows.

The array column has no index, so the update reads the whole table, and every changed row also costs an entry in most of its
indexes.
