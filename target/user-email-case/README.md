# User email case

A slice of the accounts from [Infisical](https://github.com/Infisical/infisical): the users, whom every login reads and
writes, and the migration that puts their emails and usernames in lower case, so that an address is found however it is typed.

The migration and the writes are third-party code under the MIT licence (see `../certificates/LICENSE`), not written in this
project. They come from Infisical outside any `ee/` folder, at two commits:

- `6188de43e472e4806885afcd84a9d6fc493b162e`, just before the migration: the schema and the writes in `oldWriters`.
- `f85add7cca3313cdbc74c5980fd25692cb815caa`, which has the migration `20250430174352_email-case-change.ts`: the writes in
  `newWriters`.

## What was adapted

- `migrations/20250430174352_email-case-change.ts` is rewritten so that it can run while both releases write; upstream's
  version is in `test/judge/originals/user-email-case/`. See below.
- `writers.ts` holds the SQL Knex produces for upstream's DAL calls, not the services that make them.

## The rewrite

Upstream's version ran in one transaction: its first update locked every user who is not a ghost until the end, and its
plain `CREATE INDEX` then took a SHARE lock that waited for every write under way. Logins and email verifications that
waited for their row deadlocked with it (40P01), and writes queued behind it for about a second. The rewrite gives the same
schema and the same users, in steps that each commit on their own (`config = { transaction: false }`):

1. `users_lower_username_idx` on `lower(username)`, built `CONCURRENTLY` through `ensureIndex`, which lets writes go on,
   adopts the index upstream's version built and rebuilds one an interrupted run left invalid. It comes first, because the
   check for another user with the same name in another case uses it. Postgres keeps it in step with every write. The
   build runs on a connection of its own, not one from Knex's pool, so waiting for it starves no batch, and closing that
   connection ends a build whose migration is stopped. `username` is a `varchar`, so Postgres prints the expression as
   `lower((username)::text)` however it was written; the migration writes it the same way because `ensureIndex` compares
   the text.
2. One walk over the users in `id` order, 1,000 ids per transaction with a pause of 50 ms between them, which lowers the
   email and the username of each user who is not a ghost in one update. A username is left as it is when another user, a
   ghost too, has it in another case, as upstream's does. Rows that are already in lower case are not written.

Each batch runs through `briefly` in `../certificates/online.ts`: a `lock_timeout` of 100 ms, so a batch that meets a row a
login holds gives way, and is tried again after a pause. Rows an interrupted run lowered no longer match, so running `up`
again only passes over them. `runBackfill` cannot do the walk: it needs an integer key, and `users` has only a uuid.

`down` drops the index `CONCURRENTLY` and, like upstream's, leaves the emails and usernames in lower case. No column is
renamed or dropped, so there is no contract step.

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

## What to know when judging

The running release inserts an address as it was typed. It may do so after the first update has read the table, and goes on
after the migration, so upstream's version does not promise that no capitals are left. The agree queries therefore ask only
about users created before the migration, whom the seed dates before 2025. Ghosts, and usernames that differ only in case,
must stay as they were.

The seed has 100,000 users instead of a million. With a million, upstream's last update was still running after five minutes,
even without writers: its `NOT IN` compares every username that has capitals with a list of about 20,000 duplicates, because
Postgres plans a materialised subplan, not a hashed one, with the default `work_mem` of 4 MB. That left no finished schema to
hand to a rewrite. With 100,000 upstream's migration completes in under two seconds and still blocks a write for about 1.2 s
(median of three runs on the same machine).

The judge sends writes, not reads. The running release looks for a username exactly as typed, so once the names are in lower
case it no longer finds a user who types capitals. Neither upstream's version nor a rewrite of the migration alone can help
that. A trigger that lowers what the running release inserts would be a lost write to the judge.
