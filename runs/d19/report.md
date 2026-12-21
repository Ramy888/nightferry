# Morning Report: night d19

> Decide whether to merge the six ready migrations. Six passed review and quality gate: 20251021112356\_add-certificate-auto-renewal, 20261119230000\_event-outbox-require-event-id, 20250429203304\_certificates-ca-relation-removal, 20260205204147\_redact-secret-version-values, 20260608123213\_add-certificate-requests-certificate-id-index, 20241213122320\_add-index-for-secret-version-v2-folder. Two are parked: 20260824173418\_add-certificate-order-id and 20241014084900\_identity-multiple-auth-methods. Two destructive steps need a person's signature before any release drops the old shape.
>
> Summary by nvidia/nemotron-3.5-super-vl-120b-a12b; everything below is computed from the evidence.

**8 migrations of 10 were rehearsed: 6 are ready to merge, 2 were safe as they were, 2 are parked.**

What waits for you, most urgent first:

1. Merge [pull request 18](https://github.com/Ramy888/nightferry/pull/18): **20251021112356\_add-certificate-auto-renewal**.
2. Merge [pull request 19](https://github.com/Ramy888/nightferry/pull/19): **20261119230000\_event-outbox-require-event-id**.
3. Merge [pull request 20](https://github.com/Ramy888/nightferry/pull/20): **20250429203304\_certificates-ca-relation-removal**.
4. Merge [pull request 21](https://github.com/Ramy888/nightferry/pull/21): **20260205204147\_redact-secret-version-values**.
5. Merge [pull request 22](https://github.com/Ramy888/nightferry/pull/22): **20260608123213\_add-certificate-requests-certificate-id-index**.
6. Merge [pull request 23](https://github.com/Ramy888/nightferry/pull/23): **20241213122320\_add-index-for-secret-version-v2-folder**.
7. Sign the destructive step `target/certificates/contract/20251021112357_drop-auto-renew-days.ts` on the branch `night/d19-certificates`. It drops: `DROP TRIGGER IF EXISTS trg_sync_config_auto_renew_days ON "pki_api_enrollment_configs"`; `DROP FUNCTION IF EXISTS trg_sync_config_auto_renew_days()`; `ALTER TABLE "pki_api_enrollment_configs" DROP COLUMN "autoRenewDays"`. Nothing runs it; that is for a person to do, once no release needs the old shape.
8. Sign the destructive step `target/event-outbox/contract/20261219000000_event-outbox-drop-idempotency-key.ts` on the branch `night/d19-event-outbox`. It drops: `DROP TRIGGER IF EXISTS "event_outbox_keep_event_id_in_step_insert" ON "event_outbox"`; `DROP TRIGGER IF EXISTS "event_outbox_keep_event_id_in_step_update" ON "event_outbox"`; `DROP FUNCTION IF EXISTS "event_outbox_keep_event_id_in_step"()`; `ALTER TABLE "event_outbox" DROP COLUMN IF EXISTS "idempotencyKey"`. Nothing runs it; that is for a person to do, once no release needs the old shape.
9. Look at **20260824173418\_add-certificate-order-id**, parked at planning the rewrite: could not hand out the stage: canceling statement due to user request
10. Look at **20241014084900\_identity-multiple-auth-methods**, parked at rehearsing the original: \<path\> did not finish within 1200000 ms and was killed

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20251021112356\_add-certificate-auto-renewal | hurts | 816 ms | 9 ms | 2726 | 0 | 2 | [18](https://github.com/Ramy888/nightferry/pull/18) | ready to merge |
| 20261119230000\_event-outbox-require-event-id | hurts | 185 ms | 68 ms | 0 | 0 | 1 | [19](https://github.com/Ramy888/nightferry/pull/19) | ready to merge |
| 20260824173418\_add-certificate-order-id | — | — | — | — | — | — | — | parked |
| 20241014084900\_identity-multiple-auth-methods | — | — | — | — | — | — | — | parked |
| 20250429203304\_certificates-ca-relation-removal | hurts | 15702 ms | 60 ms | 1374 | 0 | 2 | [20](https://github.com/Ramy888/nightferry/pull/20) | ready to merge |
| 20260205204147\_redact-secret-version-values | hurts | 274 ms | 3 ms | 0 | 0 | 3 | [21](https://github.com/Ramy888/nightferry/pull/21) | ready to merge |
| 20250305131152\_add-actor-id-to-secret-versions-v2 | safe | 136 ms | — | 0 | — | — | — | safe as it was |
| 20251127192155\_adds-sub-organization-id-to-identity-access-tokens | safe | 84 ms | — | 0 | — | — | — | safe as it was |
| 20260608123213\_add-certificate-requests-certificate-id-index | hurts | 1541 ms | 16 ms | 0 | 0 | 1 | [22](https://github.com/Ramy888/nightferry/pull/22) | ready to merge |
| 20241213122320\_add-index-for-secret-version-v2-folder | hurts | 447 ms | 7 ms | 0 | 0 | 2 | [23](https://github.com/Ramy888/nightferry/pull/23) | ready to merge |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A dash means not measured.

## What happened to each

### 20251021112356\_add-certificate-auto-renewal

What it did to the running app, on a copy with 1000000 rows:

- create-api-config failed 6 times with 42703 (undefined column) while the migration ran
- update-api-config failed 6 times with 42703 (undefined column) while the migration ran
- create-api-config failed 1358 times with 42703 (undefined column) after the migration
- update-api-config failed 1356 times with 42703 (undefined column) after the migration
- "autoRenewDays equals renewBeforeDays in every API config" could not be checked: 42703 (undefined column), column "autoRenewDays" does not exist
- and 2 more

The rewrite:

- Round 1 (`7fe6f0d1`, 14 files changed since the start): The migration now runs while both releases write, and it no longer renames or drops anything. \`npm run typecheck\` and \`npm test\` both pass (1,069 tests); only the README changed after that run. I haven't timed how long writes are blocked on 1,000,000 rows. The new test runs the judge at 1,000 rows and ignores blocking time, so the 250 ms bound is still for the night's judge to confirm. \*\*Migratio…
  - Sent back by the review: test/target/certificates-dal.test.ts, at "await migrateTo(url, "latest");": A line was added to beforeAll that migrates to latest, which is a test change that makes the DAL tests exercise the rewritten schema rather than the base schema; th…; test/target/certificates-writers.test.ts, at "const runOnce = (attempt: number, writers = certificateWriters) =\>": runOnce gained a writers parameter defaulting to certificateWriters, and a new test asserts nextCertificateWriters' SQL equal…; test/target/certificates-rehearse.test.ts, at "expect(result.rewrittenTables).toEqual(\[\]);": An assertion was added that no tables were rewritten, which is a new check introduced by the rewrite; it is not a weakening, but it is part of the …
- Round 2 (`488ad14b`, 14 files changed since the start): The migration now runs without renaming or dropping any table or column, and both releases' writes succeed during and after it. \`npm run typecheck\` and \`npm test\` pass (1,072 tests). The 250 ms limit on blocked writes is still unconfirmed: the judge test ignores blocking time because it depends on machine load, so the night's judge has to measure it. \*\*Review findings\*\* - \*\*DAL tests:\*\* I removed…
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- test/target/certificates-auto-renewal.test.ts, at "expect(table!.constraints.filter(({ validated }) =\> !validated)).toEqual(\[\]);": The migration adds foreign keys NOT VALID and validates them separately, yet expectComplete asserts there are no unvalidated constraints on certificates. That test assertion was weakened from checking the foreign keys exist to checking none are unvalidated, which passes even if the migration never validates them; it no longer verifies the migration's own NOT-VALID-then-validate behavior. (change: Change the assertion to require the two certificate foreign-key constraints exist and are validated, e.g. filter constraints by conname matching certificates\_\*\_foreign and expect validated to be true for each.)

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20261119230000\_event-outbox-require-event-id

What it did to the running app, on a copy with 1000000 rows:

- destroyed: column event\_outbox.idempotencyKey is gone; this needs a person's signature

The rewrite:

- Round 1 (`11fe31e2`, 7 files changed since the start): The migration now runs while the app writes, and it drops nothing: \`idempotencyKey\` and its index both stay. \`npm run typecheck\` and \`npm test\` pass (1,083 tests). In a rehearsal with live writers on 2,000 rows, it completed with no failed writes and no table rewrite. I could not run the judge, SonarQube or a coverage report, so blocked-write time at full size, Sonar findings and the 80% coverage …
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260824173418\_add-certificate-order-id

It was not rehearsed.

No model planned or reviewed it.

### 20241014084900\_identity-multiple-auth-methods

It was not rehearsed.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20250429203304\_certificates-ca-relation-removal

What it did to the running app, on a copy with 1000000 rows:

- issue-certificate failed 49 times with 23502 (not-null violation) while the migration ran
- issue-certificate failed 1325 times with 23502 (not-null violation) after the migration
- revoke-certificate was blocked for 15702 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificates (AccessExclusiveLock)

The rewrite:

- Round 1 (`575984de`, 5 files changed since the start): I was just correcting a README line; the rewrite is finished. The migration now runs without failing or blocking writes in the repo's judge, which returned "safe" against the original. That was one run on 5,000 rows, so \*\*I haven't measured the blocked-write time at 1,000,000 rows\*\*. \`npm run typecheck\` and \`npm test\` (1,057 tests) both pass. \*\*What it does now\*\* - \*\*\`20250429203304\_certificates-…
  - Sent back by the review: target/certificate-project/migrations/20250429203304\_certificates-ca-relation-removal.ts, at "// Not \`.nullable().alter()\`: that sets the type again, which Postgres refuses for a column named in a trigger.": The comment is wrong: Postgres d…
- Round 2 (`ac04997c`, 5 files changed since the start): The migration now has the corrected comment, and that is the only change this round. The rest of the Round 1 rewrite already did what the brief asks. \`npm run typecheck\` and the full \`npm test\` both pass, including the test where the judge rates the rewrite "safe" against the original. That test uses 5,000 rows; I did not re-measure on the 1,000,000-row table. \*\*The review's reason for the commen…
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/certificate-project/migrations/20250429203304\_certificates-ca-relation-removal.ts, at "// Every step commits on its own, so no lock outlives it, and every step can be run again.": This comment is wrong: validateConstraint holds an AccessExclusiveLock while it scans the whole table, and that lock can outlive a single step and block writers for the duration of the scan. (change: Remove or correct the claim that no lock outlives a step.)
- target/certificate-project/migrations/20250429203304\_certificates-ca-relation-removal.ts, at "// This takes the foreign key with it, also when an interrupted run has not added one yet.": This comment is wrong: dropping the column drops the foreign key only if the key exists; if an interrupted run added the column but died before ensureConstraint ran, no foreign key exists to be taken with it. (change: Rewrite the comment to state only that the column (and any foreign key attached to it) is dropped.)

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260205204147\_redact-secret-version-values

What it did to the running app, on a copy with 1000000 rows:

- update-secret-version was blocked for 274 ms (median of 3 runs), over the bound of 250 ms; writes waited on secret\_versions\_v2 (AccessExclusiveLock)

The rewrite:

- Round 1 (`add21228`, 3 files changed since the start): I rewrote the migration to run online. It delivers the same schema as the original, and \`npm run typecheck\` and \`npm test\` both pass (1,052 tests). I didn't re-measure the 274 ms block at 1,000,000 rows, because the judge isn't one of the commands I may run. \*\*What \`up\` does now\*\* - It runs outside a transaction, and each step checks what already exists, so an interrupted run can be repeated. - E…
  - Sent back by the review: target/secret-version-redaction/migrations/20260205204147\_redact-secret-version-values.ts, at "export const config = { transaction: false };": A migration that adds a NOT NULL column with a constant default, builds an index CONCURRENTLY, ad…; target/secret-version-redaction/migrations/20260205204147\_redact-secret-version-values.ts, at "await client.query(\`ALTER TABLE `${VERSIONS}` VALIDATE CONSTRAINT `"${name}"');":` The comment in \`waitPatiently\` and the README say validating a key…
- Round 2 (`9bfdcc45`, 3 files changed since the start): The migration now adds its columns, index and foreign keys without blocking writes, and it still delivers the original's schema and data. \`npm run typecheck\` and \`npm test\` both pass (1,057 tests). I couldn't re-measure the 274 ms blocked write, because the judge, coverage and SonarQube aren't among the commands I may run. \*\*What changed this round\*\* - \*\*Transaction guard:\*\* \`up\` and \`down\` throw…
  - Sent back by SonarQube's quality gate: new\_coverage is 61.0 (fails when LT 80)
- Round 3 (`43247faa`, 3 files changed since the start): The migration itself needed no change this round. The coverage gate failed because of how the tests loaded it, and I've fixed that. \`npm run typecheck\` and \`npm test\` both pass (1058 tests), but I haven't measured the new coverage figure: \`npm run coverage\` isn't on the list of commands I may run. CI will confirm whether it reaches 80%. \*\*Cause of the 61%:\*\* Knex loads a migrations directory with…
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/secret-version-redaction/migrations/20260205204147\_redact-secret-version-values.ts, at "// Building or dropping an index CONCURRENTLY takes the same lock, then waits for every older transaction without blocking writes.": The comment lies about \`DROP INDEX CONCURRENTLY\`: after its initial lock it does not merely wait for older transactions; it waits for all running transactions that could read the table to finish before it can drop the index, so writes are queued behind it, not simply unaffected. (change: Reword the comment so it does not claim that dropping an index CONCURRENTLY leaves writes unblocked while it waits.)

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20250305131152\_add-actor-id-to-secret-versions-v2

The judge found nothing against it on a copy with 1000000 rows.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20251127192155\_adds-sub-organization-id-to-identity-access-tokens

The judge found nothing against it on a copy with 1000000 rows.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260608123213\_add-certificate-requests-certificate-id-index

What it did to the running app, on a copy with 1000000 rows:

- create-certificate-request was blocked for 1541 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificate\_requests (ShareLock), certificates (ShareLock)

The rewrite:

- Round 1 (`b9a6a124`, 3 files changed since the start): I rewrote the migration so it builds all five indexes without blocking the app's writes. \`npm run typecheck\` and \`npm test\` both pass (1053 tests). I haven't repeated the load measurement on 1,000,000 rows, so there is no new figure to set against the 1541 ms. I also didn't run SonarQube or measure coverage. \*\*Migration\*\* - \*\*Build:\*\* \`up\` creates the same five indexes (names, columns and predica…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20241213122320\_add-index-for-secret-version-v2-folder

What it did to the running app, on a copy with 1000000 rows:

- update-secret-version was blocked for 447 ms (median of 3 runs), over the bound of 250 ms; writes waited on secret\_versions\_v2 (ShareLock)

The rewrite:

- Round 1 (`1fef5c3d`, 3 files changed since the start): The migration now builds the index with \`CREATE INDEX CONCURRENTLY\`, so inserts and updates on \`secret\_versions\_v2\` carry on during the build. \`npm run typecheck\` and \`npm test\` both pass (1054 tests). I didn't repeat the load measurement that showed the 447 ms block, so the new wait time under load is still unmeasured. \*\*What changed\*\* - \*\*\`up\`:\*\* it builds the index through \`ensureIndex\`, outsi…
  - Sent back by the review: target/secret-version-folder-index/migrations/20241213122320\_add-index-for-secret-version-v2-folder.ts, at "// The name Knex gives \`t.index("folderId")\`, so the schema is the one upstream's migration leaves.": The comment states the index n…; test/target/secret-version-folder-index-migration.test.ts, at "expect((await client.query(sql, params?.(n))).rowCount, name).toBe(1);": The write helper relies on \`rowCount\` to confirm each insert, but it never checks that \`folderId\` was ac…
- Round 2 (`e25c7edd`, 3 files changed since the start): Both round 1 review findings are fixed, and \`npm run typecheck\` and \`npm test\` pass (59 files, 1054 tests). I did not re-measure the 447 ms write block under the 1M-row load. The evidence that writes aren't blocked is a test that runs every app write while the index is being built, with a 1 s \`lock\_timeout\`. \*\*Changes this round\*\* - \*\*Migration comment:\*\* it no longer says Knex generates the inde…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

## The night itself

- Begun: 2026-12-19 20:45:51 UTC
- Ended: 2026-12-20 00:11:14 UTC, night over: 2 done, 6 waiting, 2 parked
- Awake: 3 h 25 min, in 1 start of the command
- Longest stretch without a log line: 20 min 1 s
- Process kills it recovered from: 0
- Model fallbacks: 42
- Calls to GitHub that had to be repeated: 3

## How to check it yourself

The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:

**20251021112356\_add-certificate-auto-renewal**, round 2:

```sh
git fetch origin night/d19-certificates
git worktree add --detach .nightferry/check/d19-certificates 488ad14b30fecd71b3ac6a888ae4b1bfef0458c1
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d19/d19-certificates/original.json", "utf8")).judged)' > .nightferry/check/d19-certificates-original.json
node src/judge/main.ts --target certificates --root .nightferry/check/d19-certificates --sha 488ad14b30fecd71b3ac6a888ae4b1bfef0458c1 --rows 1000000 --original .nightferry/check/d19-certificates-original.json --out .nightferry/check/d19-certificates-judged.json
```

**20261119230000\_event-outbox-require-event-id**, round 1:

```sh
git fetch origin night/d19-event-outbox
git worktree add --detach .nightferry/check/d19-event-outbox 11fe31e26ee4adfc6d37fc0c7be5d0f3e7dca2eb
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d19/d19-event-outbox/original.json", "utf8")).judged)' > .nightferry/check/d19-event-outbox-original.json
node src/judge/main.ts --target event-outbox --root .nightferry/check/d19-event-outbox --sha 11fe31e26ee4adfc6d37fc0c7be5d0f3e7dca2eb --rows 1000000 --original .nightferry/check/d19-event-outbox-original.json --out .nightferry/check/d19-event-outbox-judged.json
```

**20250429203304\_certificates-ca-relation-removal**, round 2:

```sh
git fetch origin night/d19-certificate-project
git worktree add --detach .nightferry/check/d19-certificate-project ac04997c003037f7369b38111288eae86c43b965
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d19/d19-certificate-project/original.json", "utf8")).judged)' > .nightferry/check/d19-certificate-project-original.json
node src/judge/main.ts --target certificate-project --root .nightferry/check/d19-certificate-project --sha ac04997c003037f7369b38111288eae86c43b965 --rows 1000000 --original .nightferry/check/d19-certificate-project-original.json --out .nightferry/check/d19-certificate-project-judged.json
```

**20260205204147\_redact-secret-version-values**, round 3:

```sh
git fetch origin night/d19-secret-version-redaction
git worktree add --detach .nightferry/check/d19-secret-version-redaction 43247faab27833702066eaa124f2451d6cb566ae
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d19/d19-secret-version-redaction/original.json", "utf8")).judged)' > .nightferry/check/d19-secret-version-redaction-original.json
node src/judge/main.ts --target secret-version-redaction --root .nightferry/check/d19-secret-version-redaction --sha 43247faab27833702066eaa124f2451d6cb566ae --rows 1000000 --original .nightferry/check/d19-secret-version-redaction-original.json --out .nightferry/check/d19-secret-version-redaction-judged.json
```

**20260608123213\_add-certificate-requests-certificate-id-index**, round 1:

```sh
git fetch origin night/d19-certificate-request-index
git worktree add --detach .nightferry/check/d19-certificate-request-index b9a6a1243293c4f5fe946015a17c3cf5bd5a4cd1
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d19/d19-certificate-request-index/original.json", "utf8")).judged)' > .nightferry/check/d19-certificate-request-index-original.json
node src/judge/main.ts --target certificate-request-index --root .nightferry/check/d19-certificate-request-index --sha b9a6a1243293c4f5fe946015a17c3cf5bd5a4cd1 --rows 1000000 --original .nightferry/check/d19-certificate-request-index-original.json --out .nightferry/check/d19-certificate-request-index-judged.json
```

**20241213122320\_add-index-for-secret-version-v2-folder**, round 2:

```sh
git fetch origin night/d19-secret-version-folder-index
git worktree add --detach .nightferry/check/d19-secret-version-folder-index e25c7edd350fd3472dafd88e935e08fabc131bbd
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d19/d19-secret-version-folder-index/original.json", "utf8")).judged)' > .nightferry/check/d19-secret-version-folder-index-original.json
node src/judge/main.ts --target secret-version-folder-index --root .nightferry/check/d19-secret-version-folder-index --sha e25c7edd350fd3472dafd88e935e08fabc131bbd --rows 1000000 --original .nightferry/check/d19-secret-version-folder-index-original.json --out .nightferry/check/d19-secret-version-folder-index-judged.json
```

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
