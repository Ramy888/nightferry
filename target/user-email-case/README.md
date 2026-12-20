# User email case

A slice of the accounts from [Infisical](https://github.com/Infisical/infisical): the users, whom every login reads and
writes, and the migration that puts their emails and usernames in lower case, so that an address is found however it is typed.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `6188de43e472e4806885afcd84a9d6fc493b162e`, just before the migration: the schema and the writes in `oldWriters`.
- `f85add7cca3313cdbc74c5980fd25692cb815caa`, which has the migration `20250430174352_email-case-change.ts`: the writes in
  `newWriters`.

## What was adapted

- `migrations/20250430174352_email-case-change.ts` is rewritten to run while the app writes: see below. Upstream's version is
  in `test/judge/originals/user-email-case/`, word for word apart from its imports and three `@ts-expect-error` comments, which
  are `@ts-ignore` there: upstream's row types, which cause those errors, are not here.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## What is this project's own

Everything else. `migrations/20250430000000_base.ts` creates `users` with every column of upstream's schema file. Upstream's
earlier migrations give the types, the defaults, the trigger that sets `updatedAt`, and the only index besides the primary key,
the unique username; the one on the email was dropped in 2024. Read from the files, not from a database, so a change made
in any other way would be missed.

The addresses are made up, and so is the form of a ghost's, the account a project uses for itself. Of every hundred users the
seed makes one ghost, two pairs whose usernames differ only in case, and one from LDAP without an email. About a quarter of
the others have capitals.

## What is left out

- `verifyEmailVerificationCode`, which sets a username to the user's email and may delete other accounts.
- The sign-up through an OAuth provider, which changes in the same way as the one by email.
- The other updates of a login (devices, MFA, locks), which have the form of the two here.

## What the rewrite changed

The migration leaves the same index, emails and usernames as upstream's, but not in one transaction:

1. It builds two indexes with `CREATE INDEX CONCURRENTLY`, which lets writes go on: `users_lower_username_idx`, which stays,
   and the helper `users_email_case_backfill_key_idx`. The helper is on a hash of the id, not on an email or a username: the
   backfills of both columns use it to find their next batch.
2. It puts the emails in lower case, then the usernames that no other user has in another case, in batches of up to 2,000 that
   each commit. A batch that waits 100 ms for a lock lets go of its rows and tries again, long before Postgres looks for a
   deadlock (after 1 s by default).
3. It drops the helper index, also with `CONCURRENTLY`.

`runBackfill` walks a table by a bigint, and the id is a uuid. So each backfill goes through a view that has the hash as its key
and only the users still to be changed; the view is dropped afterwards. The table `nightferry_backfill`, which holds the
progress, stays.

- Users without capitals are no longer written, so their `updatedAt` stays as it was. Upstream's version touched every user
  who is not a ghost.
- If someone signs up with the lower case of a username while its batch runs, the batch starts again and leaves both alone.
- It cannot run in one transaction, because of `CONCURRENTLY`, so a run that fails is not undone. It leaves some users in lower
  case and others not yet, and perhaps the helper index and a view. The app can work with that, and the next run finishes it:
  each batch commits together with its progress, so that run goes on after the last batch, rebuilds an index that is invalid,
  and drops the helper index and the view. If the process itself was killed, Knex's own lock may have to be released first,
  with `knex migrate:unlock`.
- `down` drops both indexes and the views if they are there, so it is safe after part of a run too, and forgets the progress.
  It changes no user: which letters were capitals is not recorded.
- The backfill opens connections of its own from Knex's settings. TLS options must be in the connection string (`sslmode`);
  an `ssl` object is not passed on.

With 100,000 users and batches of 1,000 the judge called it safe: it took about 3.2 s, and the longest blocked write was 12 ms
(median of three runs). It has not been measured again with batches of 2,000.

There is no trigger that puts new addresses in lower case. The running release looks for a username as it was typed, so it would
not find the account it just made. Capitals it adds during or after the migration may therefore remain, as with upstream's
version, until a later backfill once that release is gone.

## What to know when judging

The running release inserts an address as it was typed. It may do so after the first update has read the table, and goes on
after the migration, so upstream's version does not promise that no capitals are left. The agree queries therefore ask only
about users created before the migration, whom the seed dates before 2025. Ghosts, and usernames that differ only in case,
must stay as they were.

All of upstream's version runs in one transaction. The first update locks every user who is not a ghost until the end, and the index then needs
a lock on the table that waits for every write under way. A login that waits for its row meanwhile holds that up, and the
migration holds up the login: Postgres ends such a deadlock with 40P01, for either of them.

The seed has 100,000 users instead of a million. With a million, upstream's last update was still running after five minutes,
even without writers: its `NOT IN` compares every username that has capitals with a list of about 20,000 duplicates, because
Postgres plans a materialised subplan, not a hashed one, with the default `work_mem` of 4 MB. That left no finished schema to
hand to a rewrite. With 100,000 the migration completes in under two seconds and still blocks a write for about 1.2 s (median
of three runs on the same machine).

The judge sends writes, not reads. The running release looks for a username exactly as typed, so once the names are in lower
case it no longer finds a user who types capitals. Neither upstream's version nor a rewrite of the migration alone can help
that. A trigger that lowers what the running release inserts would be a lost write to the judge.
