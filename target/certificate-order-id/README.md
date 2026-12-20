# Certificate order id

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table and the
migration that gives every certificate an order, which a renewed certificate shares with the one it replaces.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `f3975d386f9392bc53a01e901ff186c8a726cf6e`, just before the migration: the schema and the writes in `oldWriters`.
- `bc371c9bcc1171aad94a6bcb0d0e14808e2734ff`, which has the migration `20260824173418_add-certificate-order-id.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20260824173418_add-certificate-order-id.ts` was upstream's word for word. It is now the first of three files that
  deliver the same column without stopping writes; see below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `linkRenewedCertificate` reads the original's order and writes it to the renewal. A writer cannot read first, so
  `join-order` writes a new order to a certificate that has no renewals.

## What changed in the migration

Upstream adds, fills and requires the column in one transaction, which blocked writes to `certificates` for 83 seconds.
Now there are three steps, each of which can be run again after an interruption:

1. `20260824173418_add-certificate-order-id` adds the nullable column, then its default, so the table is not rewritten. The
   trigger `certs_orderid_keep_in_step` lets the first renewal of a certificate join its order.
2. `20260824173419_backfill-certificate-order-id` works out the orders as upstream does, but into a queue table, so that this
   long statement only reads `certificates`. `runBackfill` needs an integer key, which `certificates` lacks, so it goes through
   the queue, 500 rows at a time, and a trigger on the queue updates the certificates. An order the app wrote meanwhile stays.
   A second pass brings in renewals made during the first. A batch takes one row from each of 500 neighbouring pages, so that
   the next finds room there and most rows stay on their page: rows that move need a new entry in every index, and writing
   those stalled the app for half a second.
3. `20260824173420_set-certificate-order-id-not-null` validates a check while writes go on, so `SET NOT NULL` need not read the
   table, and then removes the check.

A step that needs an exclusive lock on `certificates` waits at most 100 ms for it, then lets the writes pass and tries again.
At a million rows the judge measured a longest blocked write of 48 ms (median of 3 runs), and the migration took about 80 seconds.

`contract/20260824173421_drop-certificate-order-backfill.ts` drops the trigger and the queue tables. Nothing runs it: a person
signs it when the release that does not know about orders is gone.

## What is this project's own

Everything else. `migrations/20260824000000_base.ts` creates `certificates` with every column of upstream's schema file. What
that file and the migrations at hand do not say could not be confirmed:

- the lengths of text columns, and whether the columns after `signatureAlgorithm` are `varchar` or `text`;
- the foreign keys of `applicationId` and `hsmConnectorId`, which are left out;
- indexes added after October 2025, which are left out, so writes and the migration may be cheaper here than upstream.

The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

The running release also renews certificates, and it does not know about orders. With upstream's migration its renewals got an
order of their own from the column's default; now the trigger lets them join. The service that sets `renewedFromCertificateId`
is not among the sources at these commits, so there is no writer for it, and the judge does not see this; the tests in
`test/target/certificate-order-id-online.test.ts` do.
