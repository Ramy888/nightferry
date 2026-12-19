# Certificate order id

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates table and the
migration that gives every certificate an order, which a renewed certificate shares with the one it replaces.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `f3975d386f9392bc53a01e901ff186c8a726cf6e`, just before the migration: the schema and the writes in `oldWriters`.
- `bc371c9bcc1171aad94a6bcb0d0e14808e2734ff`, which has the migration `20260824173418_add-certificate-order-id.ts`: the
  writes in `newWriters`.

## What was adapted

- `migrations/20260824173418_add-certificate-order-id.ts` is upstream's word for word, apart from its imports.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.
- `linkRenewedCertificate` reads the original's order and writes it to the renewal. A writer cannot read first, so
  `join-order` writes a new order to a certificate that has no renewals.

## What is this project's own

Everything else. `migrations/20260824000000_base.ts` creates `certificates` with every column of upstream's schema file. What
that file and the migrations at hand do not say could not be confirmed:

- the lengths of text columns, and whether the columns after `signatureAlgorithm` are `varchar` or `text`;
- the foreign keys of `applicationId` and `hsmConnectorId`, which are left out;
- indexes added after October 2025, which are left out, so writes and the migration may be cheaper here than upstream.

The parent tables hold only the columns that foreign keys and the writes use.

## What is left out

The running release also renews certificates, and it does not know about orders: until it is gone, its renewals get an order
of their own from the column's default. The service that sets `renewedFromCertificateId` is not among the sources at these
commits, so there is no writer for it, and the judge does not see this.
