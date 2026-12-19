# Certificate request index

A slice of the certificate manager from [Infisical](https://github.com/Infisical/infisical): the certificates, the requests
for them, and the migration that adds five indexes on these two tables.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `cc9017389ed53696c9697cb34d3f01cbcfd2c126`, just before the migration: the schema of the requests and the writes to them.
- `7b94e9a71ad11135293307515bddd777f3affa16`, which has the migration
  `20260608123213_add-certificate-requests-certificate-id-index.ts`. It changes no write, so `newWriters` are the same.

The sources at these commits have no write to `certificates`, which the fifth index blocks. `revoke-certificate` is therefore
the one of `../certificate-order-id`, from eleven weeks later. `../certificates` has the same SQL from eight months earlier.

## What was adapted

- `migrations/20260608123213_add-certificate-requests-certificate-id-index.ts` is rewritten to run while the app writes; see
  [What the rewrite changed](#what-the-rewrite-changed). Upstream's is kept in `test/judge/originals/`.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them. Where the service leaves
  a column of an insert undefined, Knex writes `DEFAULT`; the writer leaves the column out, which stores the same.

## What is this project's own

Everything else. `migrations/20260608000000_base.ts` takes `certificates` from `../certificate-order-id` and creates
`certificate_requests` with every column of upstream's schema file.

**Upstream's `certificate_requests` is partitioned**, as a comment in `certificate-request-service.ts` says. The sources do not
say by what or into which partitions, so it is a plain table here, with the id alone as its primary key. Upstream's plain
`CREATE INDEX` blocks writes either way. A rewrite with `CREATE INDEX CONCURRENTLY` works here, but Postgres refuses it on a
partitioned table: there the index has to be built on each partition and then attached. A rewrite that is safe here is not
proven for upstream's own database.

What else could not be confirmed:

- which columns and indexes `certificates` had in June 2026, as its schema file here is from August;
- the types and lengths of the text and JSON columns, and any index the requests already had;
- what the foreign keys do on delete. The migration says that `caId`, `profileId` and `applicationId` have one; the last is left
  out, as is any on `certificateId`, `acmeOrderId` and `approvalRequestId`, because the sources do not name their tables;
- the values of `status`, `enrollmentType` and the type of an alternative name, which upstream takes from enums.

## What is left out

- The changes of a pending request's status (`transitionFromPending`, `transitionToPendingValidation`,
  `markExpiredApprovalRequests`): each takes a pending row for good, and a writer has to find one every time.
- `setPendingMessage`, which writes to the same rows that `attach-certificate` issues.

## What to know when judging

Upstream's migration builds all five indexes in one transaction. Each blocks the writes to its table from when its build starts
until the transaction ends, so writes to the requests wait for all five: `create-certificate-request` was blocked for 1541 ms.

## What the rewrite changed

The five indexes keep their names, columns and predicates. What differs is how they are built:

- Each is built with `CREATE INDEX CONCURRENTLY`, one after another and outside a transaction, so writes go on meanwhile.
  `down` drops them with `DROP INDEX CONCURRENTLY`, in reverse order.
- An interrupted run can be repeated: a valid index is kept, and an invalid one, left by a failed build, is dropped and built
  again. If the process was killed, Knex's own migration lock may have to be released first (`knex migrate:unlock`).
- An index that has one of the names but another definition stops the migration. Upstream's accepts it silently.
- `lock_timeout` is 5 seconds and `statement_timeout` 10 minutes while it runs; both are then put back. A concurrent build waits
  for the transactions already writing to its table, so one left open for longer than 5 seconds makes the migration fail. Writes
  are not blocked by that; run it again once the transaction has ended.
