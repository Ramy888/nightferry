# Certificate order id

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table and the
migration that gives every certificate an order, which a renewed certificate shares with the one it replaces.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `f3975d386f9392bc53a01e901ff186c8a726cf6e`, just before the migration: the schema and the writes in `oldWriters`.
- `bc371c9bcc1171aad94a6bcb0d0e14808e2734ff`, which has the migration `20260824173418_add-certificate-order-id.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20260824173418_add-certificate-order-id.ts` is rewritten to run while the app writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `linkRenewedCertificate` reads the original's order and writes it to the renewal. A writer cannot read first, so
  `join-order` writes a new order to a certificate that has no renewals.

## What the rewrite changed

Upstream's migration did everything in one transaction, which blocked every write to `certificates` until all rows had an
order. The rewrite delivers the same column, default and orders in steps that each commit on their own and can run again:

1. The column, its default and a trigger come together, without reading a row. No certificate is written without an order
   from then on.
2. The existing certificates get their orders in batches that walk the table in the order it is stored: two certificates on
   each of 128 pages, with a rest as long as the batch took. A batch fills whole chains of renewals, so a chain never ends
   up with two orders, also after an interruption. The walk repeats until it finds no certificate without an order, because
   an update by the app may move one behind it. As upstream's UPDATE did, this stamps `updatedAt`. The loop is the
   migration's own: `runBackfill` walks an integer key, and the table has only a uuid.
3. A check is added NOT VALID and then validated, while writes go on. With it, `SET NOT NULL` need not read the table. The
   check is dropped again.

The batches are small per page to spare the disk. The first rewrite took 1,000 certificates at a time in the order of their
ids. No write waited for a lock, yet some waited up to 20 s for the disk: every changed row moved to another page and needed
a new entry in every index. With a few rows per page, Postgres clears the old versions after each commit and the next rows
fit in their place. For a million certificates that writes 2.4 GB of pages; large batches in the order of the pages wrote
11 GB. In four runs the longest blocked write was 5, 8, 59 and 8,344 ms, so a slow disk can still hold up a write. A
transaction that stays open for long keeps Postgres from clearing old versions, so do not run this next to one. Finding
rows by page needs Postgres 14 or later to be fast.

A batch locks only certificates that still have no order, and fills only those. It moves on to the next pages once it
fills nothing there, so it never locks the same certificates twice. If the app holds a certificate in a chain, the batch
gives up at its `lock_timeout` and tries again; it does not skip that certificate, so a chain is never split.

Every strong lock is asked for with a `lock_timeout` of 100 ms and asked for again after a pause, through `briefly` in
`../certificates/online.ts`.

The trigger gives the first renewal of a certificate the order of its original when a release sets
`renewedFromCertificateId`. The running release does not know about orders, and with upstream's migration its renewals would
get an order of their own. The trigger locks the original until the writing transaction ends. That lock also makes two renewals of the same
original take turns, so only one of them joins its order, even when both are issued at once.

`down` removes the trigger, the default and NOT NULL, but keeps the column and its orders, where upstream's dropped them.
Nothing has to be contracted later except the trigger, which may stay: it agrees with what the next release does.

## What is this project's own

Everything else. `migrations/20260824000000_base.ts` creates `certificates` with every column of upstream's schema file. What
that file and the migrations at hand do not say could not be confirmed:

- the lengths of text columns, and whether the columns after `signatureAlgorithm` are `varchar` or `text`;
- the foreign keys of `applicationId` and `hsmConnectorId`, which are left out;
- indexes added after October 2025, which are left out, so writes and the migration may be cheaper here than upstream.

The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

The running release also renews certificates, and it does not know about orders: the trigger gives them theirs. The service that sets `renewedFromCertificateId` is not among the sources at these
commits, so there is no writer for it, and the judge does not see this.
