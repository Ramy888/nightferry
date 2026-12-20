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

- `migrations/20260608123213_add-certificate-requests-certificate-id-index.ts` was upstream's word for word, apart from its
  imports. It has since been rewritten so that it can run while the app is serving traffic (see below). Upstream's version
  is kept in `test/judge/originals/certificate-request-index`.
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

Upstream builds all five indexes with a plain `CREATE INDEX` in one transaction. Each holds a SHARE lock on its table from
when its build starts until the transaction ends, so writes to the requests wait for all five. Under load,
`create-certificate-request` waited 1571 ms (median of 3 runs) on that lock.

## The rewrite

The migration exports `config = { transaction: false }` and builds each index with `CREATE INDEX CONCURRENTLY` through
`ensureIndex`, one at a time and in upstream's order. `down` drops them in reverse order with `DROP INDEX CONCURRENTLY IF
EXISTS`, but only those this migration built. Both take only SHARE UPDATE EXCLUSIVE, which lets inserts and updates go on. The indexes keep upstream's names,
columns and `WHERE "<column>" IS NOT NULL` predicates.

- A valid index that is already there is kept. One that an interrupted run left invalid is dropped and built again. An
  index of the same name with another definition makes the migration fail rather than be taken for its own.
- `up` records each index it builds in `migration_created_indexes`, under the migration's id, before the build when the
  index is not there yet and again after a build or rebuild. A valid index that was already there is not recorded, so
  `down` leaves it, and it drops nothing when that table does not exist. `down` deletes each row after its drop; the table
  itself is never dropped.
- As upstream does, an index is skipped when its table or one of its columns is missing.
- No lock_timeout is set: a build that timed out would only leave an invalid index behind, and the locks it waits for do
  not block writes.
- `test/target/certificate-request-index-online.test.ts` checks that the schema matches upstream's, that the running
  release keeps writing under a 250 ms lock_timeout while a build waits for an open transaction, and that the migration
  can run again after an interruption and `down` can be repeated, and that `down` keeps an index of the same name that was
  there before `up` ran.
