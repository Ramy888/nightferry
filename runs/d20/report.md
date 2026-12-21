# Morning Report: night d20

> Decide whether to merge all 12 ready migrations, beginning with 20260824173418\_add-certificate-order-id and ending with 20250430174352\_email-case-change. Also worth knowing: three destructive steps await a person's sign-off once no release needs the old shape, covering certificate-order-id, certificate-ca-version, and certificate-policy-rename.
>
> Summary by nvidia/nemotron-3.5-super-vl-120b-a12b; everything below is computed from the evidence.

**12 migrations of 12 were rehearsed: 12 are ready to merge, 0 were safe as they were, 0 are parked.**

What waits for you, most urgent first:

1. Merge [pull request 27](https://github.com/Ramy888/nightferry/pull/27): **20260824173418\_add-certificate-order-id**.
2. Merge [pull request 28](https://github.com/Ramy888/nightferry/pull/28): **20241014084900\_identity-multiple-auth-methods**.
3. Merge [pull request 29](https://github.com/Ramy888/nightferry/pull/29): **20240802181855\_ca-cert-version**.
4. Merge [pull request 30](https://github.com/Ramy888/nightferry/pull/30): **20260316124623\_certificate-cleanup**.
5. Merge [pull request 31](https://github.com/Ramy888/nightferry/pull/31): **20240910070128\_add-pki-key-usages**.
6. Merge [pull request 32](https://github.com/Ramy888/nightferry/pull/32): **20260831165247\_certificates-remove-null-extended-key-usages**.
7. Merge [pull request 33](https://github.com/Ramy888/nightferry/pull/33): **20260112182952\_rename-certificate-template-to-certificate-policy**.
8. Merge [pull request 34](https://github.com/Ramy888/nightferry/pull/34): **20250319134021\_recursive-folder-index**.
9. Merge [pull request 35](https://github.com/Ramy888/nightferry/pull/35): **20260227211617\_add-certificate-to-resource-metadata**.
10. Merge [pull request 36](https://github.com/Ramy888/nightferry/pull/36): **20240522225402\_secrets-index-on-folder-id-user-id**.
11. Merge [pull request 37](https://github.com/Ramy888/nightferry/pull/37): **20250710022434\_add-index-for-access-token**.
12. Merge [pull request 38](https://github.com/Ramy888/nightferry/pull/38): **20250430174352\_email-case-change**.
13. Sign the destructive step `target/certificate-order-id/contract/20260824173421_drop-certificate-order-backfill.ts` on the branch `night/d20-certificate-order-id`. No DROP was recognised in it, so read what it does. Nothing runs it; that is for a person to do, once no release needs the old shape.
14. Sign the destructive step `target/certificate-ca-version/contract/20240802181901_ca-cert-version-drop-triggers.ts` on the branch `night/d20-certificate-ca-version`. It drops: `DROP TRIGGER IF EXISTS ca_version_fill_cert ON "certificate_authority_certs"`; `DROP TRIGGER IF EXISTS ca_version_stand_in_key ON "certificate_authority_certs"`; `DROP TRIGGER IF EXISTS ca_version_activate ON "certificate_authority_certs"`; `DROP TRIGGER IF EXISTS ca_version_adopt_key ON "certificate_authority_secret"`; `DROP TRIGGER IF EXISTS ca_version_fill_issued ON "certificates"`; `DROP FUNCTION IF EXISTS ca_version_fill_cert(), ca_version_stand_in_key(), ca_version_activate(), ca_version_adopt_key(), ca_version_fill_issued()`. Nothing runs it; that is for a person to do, once no release needs the old shape.
15. Sign the destructive step `target/certificate-policy-rename/contract/20260201000000_drop-certificate-template-names.ts` on the branch `night/d20-certificate-policy-rename`. No DROP was recognised in it, so read what it does. Nothing runs it; that is for a person to do, once no release needs the old shape.

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20260824173418\_add-certificate-order-id | hurts | 82689 ms | 115 ms | 0 | 0 | 1 | [27](https://github.com/Ramy888/nightferry/pull/27) | ready to merge |
| 20241014084900\_identity-multiple-auth-methods | hurts | 193 ms | 56 ms | 0 | 0 | 4 | [28](https://github.com/Ramy888/nightferry/pull/28) | ready to merge |
| 20240802181855\_ca-cert-version | hurts | 2021 ms | 34 ms | 9779 | 0 | 1 | [29](https://github.com/Ramy888/nightferry/pull/29) | ready to merge |
| 20260316124623\_certificate-cleanup | hurts | 1085 ms | 30 ms | 0 | 0 | 2 | [30](https://github.com/Ramy888/nightferry/pull/30) | ready to merge |
| 20240910070128\_add-pki-key-usages | hurts | 30355 ms | 6 ms | 3 | 0 | 4 | [31](https://github.com/Ramy888/nightferry/pull/31) | ready to merge |
| 20260831165247\_certificates-remove-null-extended-key-usages | hurts | 6674 ms | 223 ms | 0 | 0 | 1 | [32](https://github.com/Ramy888/nightferry/pull/32) | ready to merge |
| 20260112182952\_rename-certificate-template-to-certificate-policy | hurts | 1008 ms | 11 ms | 5425 | 0 | 2 | [33](https://github.com/Ramy888/nightferry/pull/33) | ready to merge |
| 20250319134021\_recursive-folder-index | hurts | 671 ms | 6 ms | 0 | 0 | 2 | [34](https://github.com/Ramy888/nightferry/pull/34) | ready to merge |
| 20260227211617\_add-certificate-to-resource-metadata | hurts | 376 ms | 2 ms | 0 | 0 | 2 | [35](https://github.com/Ramy888/nightferry/pull/35) | ready to merge |
| 20240522225402\_secrets-index-on-folder-id-user-id | hurts | 728 ms | 5 ms | 0 | 0 | 1 | [36](https://github.com/Ramy888/nightferry/pull/36) | ready to merge |
| 20250710022434\_add-index-for-access-token | hurts | 541 ms | 3 ms | 0 | 0 | 2 | [37](https://github.com/Ramy888/nightferry/pull/37) | ready to merge |
| 20250430174352\_email-case-change | hurts | 1003 ms | 5 ms | 6 | 0 | 2 | [38](https://github.com/Ramy888/nightferry/pull/38) | ready to merge |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A migration that the judge stopped at its time limit has fewer runs. A dash means not measured.

## What happened to each

### 20260824173418\_add-certificate-order-id

What it did to the running app, on a copy with 1000000 rows:

- issue-certificate was blocked for 82689 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificates (AccessExclusiveLock)

The rewrite:

- Round 1 (`f397559b`, 7 files changed since the start): The migration now runs while the app keeps writing, and the project's judge rates it \*\*safe at 1,000,000 rows\*\*. The longest blocked write was 48 ms (median of 3 runs), against a bound of 250 ms and 82,689 ms for the original. No write failed, and each migration took about 80 seconds. \`npm run typecheck\` and \`npm test\` both pass on the final code (1193 tests). The full run before that had one fai…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20241014084900\_identity-multiple-auth-methods

What it did to the running app, on a copy with 1000000 rows:

- the migration failed: it was still running after 300 s while the app kept writing, and was stopped
- "every access token has the auth method of its identity" does not hold for 504 rows

The rewrite:

- Round 1 (`df28ba9a`, 3 files changed since the start): I rewrote the migration so it runs while the app keeps writing, and \`npm run typecheck\` and \`npm test\` both pass. I only tested it on 2,500 tokens with writers running. I haven't run the judge, or the million-row load that stopped the original, because neither was among the allowed commands. \*\*How it works\*\* 1. It adds the nullable \`authMethod\` column together with the insert trigger, so logins t…
  - Sent back by the review: target/token-auth-method/migrations/20241014084900\_identity-multiple-auth-methods.ts, at "// Every step can be repeated, so a run that was interrupted is finished by running it again.": The backfill is not idempotent-safe after an interrupt…; target/token-auth-method/migrations/20241014084900\_identity-multiple-auth-methods.ts, at "// In one transaction: a login between the two would find the column required and nothing to fill it.": The comment claims the two changeTable calls a…
- Round 2 (`1785cf5b`, 5 files changed since the start): The migration is rewritten in place and can now run while the app writes. \`npm run typecheck\` passes, and so does \`npm test\` (71 files, 1,189 tests). I didn't run the judge, the coverage report or SonarQube, so I have no blocked-write time for this version. \*\*The judge will probably still object.\*\* It compares the schema with the original's and will report that \`identity\_access\_tokens.authMethod\`…
  - Sent back by the re-rehearsal: missing: identity\_access\_tokens.authMethod is not NOT NULL
- Round 3 (`ce1db09c`, 4 files changed since the start): The migration now ends with \`identity\_access\_tokens.authMethod\` as NOT NULL, the gap that sent round 2 back. \`npm run typecheck\` and \`npm test\` both pass (1,190 tests). I haven't run the judge's large rehearsal or SonarQube on this version. \*\*How the migration runs now\*\* 1. It adds the nullable column together with a trigger that fills it when a login brings no auth method. A second trigger passe…
  - Sent back by the re-rehearsal: login was blocked for 258 ms (median of 3 runs), over the bound of 250 ms
- Round 4 (`7b1e1842`, 4 files changed since the start): The migration now runs under load without stalling logins. In three runs on 1,000,000 tokens with the running release writing, the slowest write took 14 ms, against the 250 ms bound. Each migration took about 14 seconds. The typecheck passes, and so does the full test suite (1,191 tests). An earlier full run had one failure: a timing check on the \`certificates\` target, which uses none of the file…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20240802181855\_ca-cert-version

What it did to the running app, on a copy with 1000000 rows:

- the migration failed with 40P01 (deadlock detected): alter table "certificates" add column "caCertId" uuid null - deadlock detected
- the migration failed with 40P01 (deadlock detected): alter table "certificate\_authorities" add constraint "certificate\_authorities\_activecacertid\_foreign" foreign key ("activeCaCertId") references "certificate\_authority\_certs" ("id") - deadlock detected
- create-authority-key failed 2 times with 40P01 (deadlock detected) while the migration ran
- import-authority-certificate failed 1010 times with 23505 (unique violation) after the migration
- create-authority-key failed 1231 times with 23505 (unique violation) after the migration
- and 10 more

The rewrite:

- Round 1 (`52f3bfee`, 11 files changed since the start): The migration is now six small steps that can run while the app writes. This project's judge rated it \`safe\`, with no reasons against it, on 1,000,000 certificates with both releases writing. That was one run with a shorter overlap than the judge's default, and I didn't capture the blocked-write time, only that it stayed within the bound. \`npm run typecheck\` and the full \`npm test\` pass (1,195 te…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260316124623\_certificate-cleanup

What it did to the running app, on a copy with 1000000 rows:

- revoke-certificate was blocked for 1085 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificates (ShareLock)

The rewrite:

- Round 1 (`6f7b54d3`, 3 files changed since the start): I rewrote the migration so it builds the \`certificates\` index without blocking the app's writes. \`npm run typecheck\` and \`npm test\` both pass (1184 tests). I did not repeat the load measurement that gave 1085 ms, because it isn't one of the commands I may run. The 250 ms bound is therefore unconfirmed at full size. \*\*Migration (\`20260316124623\_certificate-cleanup.ts\`)\*\* - \*\*Index:\*\* it is now bui…
  - Sent back by the review: target/certificate-expiry-index/migrations/20260316124623\_certificate-cleanup.ts, at "export const config = { transaction: false };": The README states \`SET LOCAL lock\_timeout\` protects the projects lock within \`knex.transaction\`, but \`SET …; target/certificate-expiry-index/migrations/20260316124623\_certificate-cleanup.ts, at "await knex.raw(\`DROP INDEX CONCURRENTLY IF EXISTS `"${INDEX}"');":` The \`down\` migration drops the index outside any transaction only if the runner honors \`…
- Round 2 (`b17cef06`, 3 files changed since the start): I rewrote the migration so the index on \`certificates\` is built and dropped concurrently, and neither step blocks the app's writes. \`npm run typecheck\` passes, and so does \`npm test\` (1,188 tests). I did not repeat the 1M-row load measurement: the tests use 1,000 rows, so the improvement on the 1085 ms figure still has to be measured. \*\*Migration\*\* - \*\*Connection:\*\* \`up\` and \`down\` now do the ind…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20240910070128\_add-pki-key-usages

What it did to the running app, on a copy with 1000000 rows:

- issue-certificate failed 3 times with 40P01 (deadlock detected) while the migration ran
- create-template was blocked for 30355 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificates (AccessExclusiveLock), certificate\_templates (AccessExclusiveLock)

The rewrite:

- Round 1 (`eb8961a8`, 3 files changed since the start): I rewrote \`20240910070128\_add-pki-key-usages.ts\` so it no longer holds locks while it fills rows. \`npm run typecheck\` and \`npm test\` both pass (1,184 tests). I haven't run it under load on 1,000,000 rows, so the 250 ms bound and the judge's 5-minute limit are still unproven, and so are coverage and SonarQube. \*\*How the migration works now\*\* 1. \*\*Columns:\*\* it adds each of the four nullable column…
  - Sent back by the re-rehearsal: issue-certificate was blocked for 410 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificates (RowExclusiveLock)
- Round 2 (`5a8c0522`, 3 files changed since the start): The rewritten migration no longer blocks the app's writes. At 1,000,000 rows the repository's judge code gave the verdict \*\*safe\*\*: \| \| Judge, 3 runs \| \|---\|---\| \| Longest blocked write (median) \| 3 ms (bound 250 ms) \| \| Migration time \| 33–35 ms \| \| Failed writes, during or after \| 0 \| \| Schema \| matches upstream's \| \`npm run typecheck\` and the full \`npm test\` both pass. \*\*Why round 1 was slow…
  - Sent back by the review: target/certificate-key-usages/migrations/20240910070128\_add-pki-key-usages.ts, at "async function createFillFunction(knex: Knex): Promise\<void\> {": The fill function blindly sets keyUsages to digitalSignature+keyEncipherment and extendedKey…
- Round 3 (`7e71e681`, 3 files changed since the start): I rewrote the migration to follow your approach. Typecheck and all 1,186 tests pass, but I haven't measured it under load: the rehearsal wasn't among the commands I was allowed to run. \*\*The 250 ms bound still needs checking on 1,000,000 rows.\*\* \*\*What the migration does now\*\* - \*\*Columns:\*\* each of the four is added by its own \`ALTER TABLE\`, nullable and with no default. - \*\*Triggers:\*\* \`fill\_ce…
  - Sent back by the re-rehearsal: issue-certificate was blocked for 279 ms (median of 3 runs), over the bound of 250 ms
- Round 4 (`5493568d`, 3 files changed since the start): I changed the migration so it no longer rewrites the existing certificates, which I think is what held up \`issue-certificate\` in round 3. \`npm run typecheck\` and \`npm test\` both pass (1,187 tests). \*\*The 250 ms bound is still unproven\*\*: only the re-rehearsal measures it, and I'm not allowed to run that. \*\*Cause:\*\* round 3's 279 ms came with no table lock reported. That points to the load of upda…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260831165247\_certificates-remove-null-extended-key-usages

What it did to the running app, on a copy with 1000000 rows:

- assign-certificate was blocked for 6674 ms (median of 3 runs), over the bound of 250 ms

The rewrite:

- Round 1 (`2cf3a340`, 3 files changed since the start): I rewrote the migration so it cleans \`certificates\` in small batches that each commit on their own, instead of one long update. \`npm run typecheck\` and \`npm test\` both pass (1184 tests). I haven't run the judge on a million rows, so the new blocked time for \`assign-certificate\` against the 250 ms bound is \*\*not yet measured\*\*. \*\*How it works now\*\* - It goes through the certificates in id order, 1…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260112182952\_rename-certificate-template-to-certificate-policy

What it did to the running app, on a copy with 100000 rows:

- create-policy failed 9 times with 42P01 (undefined table) while the migration ran
- update-policy failed 9 times with 42P01 (undefined table) while the migration ran
- create-profile failed 6 times with 42703 (undefined column) while the migration ran
- create-profile failed 3 times with 40P01 (deadlock detected) while the migration ran
- update-profile failed 7 times with 42703 (undefined column) while the migration ran
- and 9 more

The rewrite:

- Round 1 (`6ab29a6c`, 6 files changed since the start): The migration now runs while the app is writing, without failing or noticeably blocking its writes. Nothing is renamed or dropped. With 100,000 rows and three runs under load, the repo's judge called it safe, with no reasons against it. \`npm run typecheck\` and the full \`npm test\` (1,195 tests) pass. \*\*How it works\*\* - \*\*New names:\*\* \`pki\_certificate\_policies\` and \`certificatePolicyId\` are added b…
  - Sent back by the review: target/certificate-policy-rename/migrations/20260112182952\_rename-certificate-template-to-certificate-policy.ts, at "ids: \`SELECT id FROM `"${PROFILES}"` WHERE "certificatePolicyId" IS NULL\`,": The profile backfill list is captured after the …; target/certificate-policy-rename/migrations/20260112182952\_rename-certificate-template-to-certificate-policy.ts, at "\`ALTER TABLE `"${PROFILES}"` DROP COLUMN IF EXISTS "certificatePolicyId"\`": Down drops certificatePolicyId without first rest…; target/certificate-policy-rename/contract/20260201000000\_drop-certificate-template-names.ts, at "await trx.raw(\`ALTER TABLE pki\_certificate\_profiles DROP COLUMN IF EXISTS "certificateTemplateId"\`);": The contract drops the old column withou…; and 4 more
- Round 2 (`d13c94dd`, 7 files changed since the start): The migration is rewritten, and all seven points from the round 1 review are dealt with. \`npm run typecheck\` passes and so does \`npm test\` (1,200 tests). I haven't re-run the load measurement, so the 250 ms bound is unconfirmed. I also didn't run coverage or SonarQube, as those commands weren't allowed. \*\*What changed for each review point\*\* - \*\*Interrupted runs:\*\* every run now looks again for t…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20250319134021\_recursive-folder-index

What it did to the running app, on a copy with 1000000 rows:

- update-folder was blocked for 671 ms (median of 3 runs), over the bound of 250 ms; writes waited on secret\_folders (ShareLock)

The rewrite:

- Round 1 (`e5358f8a`, 3 files changed since the start): The migration now builds and drops the \`secret\_folders\` index without blocking folder creates or updates, and it leaves the same index as before. \`npm run typecheck\` and the full \`npm test\` both pass (1185 tests). I did not re-run the load measurement that gave 671 ms. The evidence here is that both writes succeed under a 250 ms \`lock\_timeout\` while a build or drop is in progress. \*\*The migration…
  - Sent back by the review: target/folder-index/migrations/20250319134021\_recursive-folder-index.ts, at "// Both statements wait for open transactions without blocking a write, so they may wait longer than a write may.": The comment misstates lock behavior: CREATE/DRO…; target/folder-index/migrations/20250319134021\_recursive-folder-index.ts, at "// The name Knex gave the index in the original migration, so that the schema stays the same.": The comment names the wrong migration; it attributes the index name…
- Round 2 (`1c1f62a3`, 3 files changed since the start): The folder-index migration now builds and drops its index \`CONCURRENTLY\`, outside any transaction, and round 1's two disputed comments are reworded. \`npm run typecheck\` and \`npm test\` both pass (1189 tests). I didn't re-run the load measurement behind the 671 ms figure. The tests do show \`create-folder\` and \`update-folder\` succeeding under a 250 ms lock limit while the migration waits on an open t…
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/folder-index/migrations/20250319134021\_recursive-folder-index.ts, at "// The default name Knex gives an index on these columns, so that the schema is the same as with \`t.index()\`.": The comment is a lie: Knex generates index names with the column names as given (camelCase preserved), so \`t.index(\["parentId", "name"\])\` names the index \`secret\_folders\_parentId\_name\_index\`, not \`secret\_folders\_parentid\_name\_index\`. The rewritten migration therefore leaves a differently named index than upstream's \`t.index()\`, so the schema is not the same. (change: Either drop the misleading comment and document the exact chosen name, or rename the index to \`secret\_folders\_parentId\_name\_index\` to match what \`t.index()\` would produce and keep the schema identical.)

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20260227211617\_add-certificate-to-resource-metadata

What it did to the running app, on a copy with 1000000 rows:

- revoke-certificate was blocked for 376 ms (median of 3 runs), over the bound of 250 ms; writes waited on certificates (ShareRowExclusiveLock), resource\_metadata (AccessExclusiveLock)

The rewrite:

- Round 1 (`8d8c2aac`, 3 files changed since the start): I rewrote the migration so its heavy steps no longer block the app's writes. \`npm run typecheck\` and \`npm test\` both pass (1193 tests). I did not measure it under load on 1,000,000 rows, so the 250 ms bound still needs the judge's run. \*\*How \`up\` works now\*\* - It runs outside a transaction, so each statement releases its locks straight away. - It adds the nullable columns, then adds each foreign …
  - Sent back by the review: target/metadata-certificate/migrations/20260227211617\_add-certificate-to-resource-metadata.ts, at "// The foreign keys have the names Knex gave them, the second cut to the 63 bytes Postgres keeps, so \`dropForeign\` finds them.": A comment th…
- Round 2 (`62b9d093`, 3 files changed since the start): The migration is ready for another review. The round 1 file already had the non-blocking locking, so this round only corrects the false comment and adds a test for what it now says. \`npm run typecheck\` and the full \`npm test\` both pass on the final files. I did not re-run the load measurement, so I have no new figure to set against the 376 ms. \*\*Changed this round\*\* - \*\*Comment:\*\* it no longer me…
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/metadata-certificate/migrations/20260227211617\_add-certificate-to-resource-metadata.ts, at "// The foreign keys keep the names the original migration gave them: what Knex generates, as Postgres stores it in 63 bytes.": The comment misstates how the names are produced. The migration hardcodes the constraint names; it does not ask Knex to generate them, and \`up\` never reads any name from Knex or from the original migration. The names are literal strings chosen to match what the original produced. (change: Reword the comment so it says the names are hardcoded to match the original migration's generated constraint names (which fit Postgres's 63-byte identifier limit), not that Knex generates them in this file.)
- test/target/metadata-certificate.test.ts, at "await Promise.all(\[migrateTo(url, migrations, "latest"), writeDuringBuild()\]);": The concurrency test can deadlock: \`writeDuringBuild\` blocks waiting for \`pg\_stat\_progress\_create\_index\` to show a row before it issues the new-release writes, while the migration's concurrent index build itself needs a lock on \`resource\_metadata\`; those writes are the very load that can make the build wait, so the build may never start progressing and the test hangs instead of proving both releases can write during the build. (change: Restructure the test so the writes begin independently of the index-build progress signal (for example, start the new-release writer immediately and separately assert the build later ran to completion), removing the circular wait between the build starting and the writes being issued.)

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20240522225402\_secrets-index-on-folder-id-user-id

What it did to the running app, on a copy with 1000000 rows:

- update-secret was blocked for 728 ms (median of 3 runs), over the bound of 250 ms; writes waited on secrets (ShareLock)

The rewrite:

- Round 1 (`21808ded`, 3 files changed since the start): I rewrote the migration so it builds the index without making the app's reads or writes wait. \`npm run typecheck\` and \`npm test\` both pass (1,188 tests). I didn't repeat the 1,000,000-row load measurement, so there is no new figure to set against the 728 ms. The tests show that writes go through while the build is in progress, on 1,000 rows. \*\*What changed\*\* - \*\*\`up\`\*\*: runs outside a transaction…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20250710022434\_add-index-for-access-token

What it did to the running app, on a copy with 1000000 rows:

- revoke-token was blocked for 541 ms (median of 3 runs), over the bound of 250 ms; writes waited on identity\_access\_tokens (ShareLock)

The rewrite:

- Round 1 (`9c36fc3a`, 3 files changed since the start): I rewrote the migration so that logins, renewals and revocations carry on while both indexes are built or dropped. Typecheck passes, and so do all 1,185 tests. I didn't repeat the load measurement (541 ms against the 250 ms bound) or run SonarQube or a coverage report, since only those two commands were allowed. \*\*The migration\*\* (\`20250710022434\_add-index-for-access-token.ts\`) - It creates the s…
  - Sent back by the review: target/token-indexes/migrations/20250710022434\_add-index-for-access-token.ts, at "await client.query(\`SET lock\_timeout = `'${original.lock}'');":` \`down\` issues \`DROP INDEX CONCURRENTLY IF EXISTS\` while \`lock\_timeout\` is 5 minutes; a concurre…
- Round 2 (`c057c5b1`, 3 files changed since the start): The migration no longer cuts off an index build or drop after 5 minutes, which was the problem the round-1 review found. \`npm run typecheck\` and \`npm test\` both pass. I didn't re-run the load measurement on 1,000,000 rows, so the 250 ms bound for \`revoke-token\` still needs the judge to confirm it. \*\*What changed\*\* - \*\*Migration:\*\* round 1 already built and dropped both indexes \`CONCURRENTLY\`, out…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

### 20250430174352\_email-case-change

What it did to the running app, on a copy with 100000 rows:

- verify-email failed 3 times with 40P01 (deadlock detected) while the migration ran
- login failed 3 times with 40P01 (deadlock detected) while the migration ran
- sign-up was blocked for 1003 ms (median of 3 runs), over the bound of 250 ms; writes waited on users (ShareLock)

The rewrite:

- Round 1 (`93f58d68`, 3 files changed since the start): The migration now runs while the app is writing, and \`npm run typecheck\` and \`npm test\` (1,186 tests) both pass. \*\*I left out the trigger from step 4\*\*, because it would break the running release. I ran the repo's judge on 100,000 users, three times, while the rest of the test suite was running: \| \| Result \| \|---\|---\| \| Verdict \| safe \| \| Longest blocked write (median) \| 12 ms, against a 250 ms …
  - Sent back by the review: target/user-email-case/migrations/20250430174352\_email-case-change.ts, at "export const config = { transaction: false };": A migration marked non-transactional performs DDL and data changes without atomicity: if the backfill fails partway, …; target/user-email-case/migrations/20250430174352\_email-case-change.ts, at "const KEY\_INDEX = `'${TableName.Users}_email_case_key_idx';":` The index name says it is for email case, but it is a helper index on hash(id) used to walk both the ema…
- Round 2 (`676b74d1`, 3 files changed since the start): Both round 1 review points are fixed, and \`npm run typecheck\` and \`npm test\` (1,188 tests) pass. The lock-time measurement under load hasn't been repeated with the new batch size, because I could only run those two commands. \*\*Migration\*\* - The helper index is now \`users\_email\_case\_backfill\_key\_idx\`. - It still runs with \`transaction: false\`, and a comment now explains why that is safe. Each batc…
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/user-email-case/migrations/20250430174352\_email-case-change.ts, at "async function withConnection(knex: Knex, use: (client: Client, url: string) =\> Promise\<void\>): Promise\<void\> {": withConnection requires a use callback taking both client and url, but down calls it with a callback taking only client, so the url the backfill needs is never passed to down's client; the shared helper's url argument is a lie here. (change: Make down's callback accept and ignore the url parameter so the signature matches withConnection and nothing is silently dropped.)
- target/user-email-case/migrations/20250430174352\_email-case-change.ts, at "const plan = { id, table: id, key: "key", set: `'${column}` = `lower(${column})',` where: "true", batchSize: BATCH\_SIZE };": The backfill plan treats the view (id) as the table and filters with where "true", so it re-checks every user each run instead of resuming only the users still to be changed; progress in nightferry\_backfill is not wired into the scan, so an interrupted backfill cannot reliably resume from where it stopped. (change: Add the backfill progress condition to plan.where so runBackfill resumes from the last completed batch rather than re-scanning the whole view.)
- target/user-email-case/migrations/20250430174352\_email-case-change.ts, at "const url = new `URL(databaseUrl("postgres://localhost",` database));": urlOf rebuilds a connection URL as `postgres://localhost` and only adds settings from knex's connectionSettings, dropping knex's actual host, port, and ssl configuration; TLS options such as sslmode are not reliably carried onto the backfill's separate connections. (change: Build the backfill URL from knex's actual connection settings (host, port, sslmode) instead of hardcoding `postgres://localhost.)`
- target/user-email-case/migrations/20250430174352\_email-case-change.ts, at "await withConnection(knex, async (client) =\> {": down opens its own connection and drops the helper index and username index with CONCURRENTLY while knex may still hold its migration lock, which can fail or deadlock instead of cleanly releasing what a partial run left behind. (change: Have down use knex's existing connection/transaction context for its cleanup so it does not open a competing connection while the migration lock is held.)

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

## The night itself

- Begun: 2026-12-20 00:55:33 UTC
- Ended: 2026-12-20 06:22:17 UTC, night over: 0 done, 12 waiting, 0 parked
- Awake: 5 h 26 min, in 1 start of the command
- Longest stretch without a log line: 31 min 36 s
- Process kills it recovered from: 0
- Model fallbacks: 71
- Calls to GitHub that had to be repeated: 8

## How to check it yourself

The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:

**20260824173418\_add-certificate-order-id**, round 1:

```sh
git fetch origin night/d20-certificate-order-id
git worktree add --detach .nightferry/check/d20-certificate-order-id f397559b7e38472a550f1005e01f18f57a04fb4e
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-certificate-order-id/original.json", "utf8")).judged)' > .nightferry/check/d20-certificate-order-id-original.json
node src/judge/main.ts --target certificate-order-id --root .nightferry/check/d20-certificate-order-id --sha f397559b7e38472a550f1005e01f18f57a04fb4e --rows 1000000 --original .nightferry/check/d20-certificate-order-id-original.json --out .nightferry/check/d20-certificate-order-id-judged.json
```

**20241014084900\_identity-multiple-auth-methods**, round 4:

```sh
git fetch origin night/d20-token-auth-method
git worktree add --detach .nightferry/check/d20-token-auth-method 7b1e1842ea77a1d6ac18a0b4ac81d6f9dbe3230e
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-token-auth-method/original.json", "utf8")).judged)' > .nightferry/check/d20-token-auth-method-original.json
node src/judge/main.ts --target token-auth-method --root .nightferry/check/d20-token-auth-method --sha 7b1e1842ea77a1d6ac18a0b4ac81d6f9dbe3230e --rows 1000000 --original .nightferry/check/d20-token-auth-method-original.json --out .nightferry/check/d20-token-auth-method-judged.json
```

**20240802181855\_ca-cert-version**, round 1:

```sh
git fetch origin night/d20-certificate-ca-version
git worktree add --detach .nightferry/check/d20-certificate-ca-version 52f3bfee96b6e6253126488e0462abfd629737cc
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-certificate-ca-version/original.json", "utf8")).judged)' > .nightferry/check/d20-certificate-ca-version-original.json
node src/judge/main.ts --target certificate-ca-version --root .nightferry/check/d20-certificate-ca-version --sha 52f3bfee96b6e6253126488e0462abfd629737cc --rows 1000000 --original .nightferry/check/d20-certificate-ca-version-original.json --out .nightferry/check/d20-certificate-ca-version-judged.json
```

**20260316124623\_certificate-cleanup**, round 2:

```sh
git fetch origin night/d20-certificate-expiry-index
git worktree add --detach .nightferry/check/d20-certificate-expiry-index b17cef0657bcbfc1649733bdd4a553822f091a09
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-certificate-expiry-index/original.json", "utf8")).judged)' > .nightferry/check/d20-certificate-expiry-index-original.json
node src/judge/main.ts --target certificate-expiry-index --root .nightferry/check/d20-certificate-expiry-index --sha b17cef0657bcbfc1649733bdd4a553822f091a09 --rows 1000000 --original .nightferry/check/d20-certificate-expiry-index-original.json --out .nightferry/check/d20-certificate-expiry-index-judged.json
```

**20240910070128\_add-pki-key-usages**, round 4:

```sh
git fetch origin night/d20-certificate-key-usages
git worktree add --detach .nightferry/check/d20-certificate-key-usages 5493568d5ef45d24c84e67586ebf4f556524a8dc
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-certificate-key-usages/original.json", "utf8")).judged)' > .nightferry/check/d20-certificate-key-usages-original.json
node src/judge/main.ts --target certificate-key-usages --root .nightferry/check/d20-certificate-key-usages --sha 5493568d5ef45d24c84e67586ebf4f556524a8dc --rows 1000000 --original .nightferry/check/d20-certificate-key-usages-original.json --out .nightferry/check/d20-certificate-key-usages-judged.json
```

**20260831165247\_certificates-remove-null-extended-key-usages**, round 1:

```sh
git fetch origin night/d20-certificate-null-usages
git worktree add --detach .nightferry/check/d20-certificate-null-usages 2cf3a34093291db89b769ee9cfa36fdb91c74c45
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-certificate-null-usages/original.json", "utf8")).judged)' > .nightferry/check/d20-certificate-null-usages-original.json
node src/judge/main.ts --target certificate-null-usages --root .nightferry/check/d20-certificate-null-usages --sha 2cf3a34093291db89b769ee9cfa36fdb91c74c45 --rows 1000000 --original .nightferry/check/d20-certificate-null-usages-original.json --out .nightferry/check/d20-certificate-null-usages-judged.json
```

**20260112182952\_rename-certificate-template-to-certificate-policy**, round 2:

```sh
git fetch origin night/d20-certificate-policy-rename
git worktree add --detach .nightferry/check/d20-certificate-policy-rename d13c94dd568c394890287f73724e687c80fb8c10
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-certificate-policy-rename/original.json", "utf8")).judged)' > .nightferry/check/d20-certificate-policy-rename-original.json
node src/judge/main.ts --target certificate-policy-rename --root .nightferry/check/d20-certificate-policy-rename --sha d13c94dd568c394890287f73724e687c80fb8c10 --rows 100000 --original .nightferry/check/d20-certificate-policy-rename-original.json --out .nightferry/check/d20-certificate-policy-rename-judged.json
```

**20250319134021\_recursive-folder-index**, round 2:

```sh
git fetch origin night/d20-folder-index
git worktree add --detach .nightferry/check/d20-folder-index 1c1f62a3edc9d7a36b87e0b3b552369eb107ba4c
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-folder-index/original.json", "utf8")).judged)' > .nightferry/check/d20-folder-index-original.json
node src/judge/main.ts --target folder-index --root .nightferry/check/d20-folder-index --sha 1c1f62a3edc9d7a36b87e0b3b552369eb107ba4c --rows 1000000 --original .nightferry/check/d20-folder-index-original.json --out .nightferry/check/d20-folder-index-judged.json
```

**20260227211617\_add-certificate-to-resource-metadata**, round 2:

```sh
git fetch origin night/d20-metadata-certificate
git worktree add --detach .nightferry/check/d20-metadata-certificate 62b9d0938ca5ca7eb0465ff861697ca7d2b2d0a9
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-metadata-certificate/original.json", "utf8")).judged)' > .nightferry/check/d20-metadata-certificate-original.json
node src/judge/main.ts --target metadata-certificate --root .nightferry/check/d20-metadata-certificate --sha 62b9d0938ca5ca7eb0465ff861697ca7d2b2d0a9 --rows 1000000 --original .nightferry/check/d20-metadata-certificate-original.json --out .nightferry/check/d20-metadata-certificate-judged.json
```

**20240522225402\_secrets-index-on-folder-id-user-id**, round 1:

```sh
git fetch origin night/d20-secret-indexes
git worktree add --detach .nightferry/check/d20-secret-indexes 21808dedc3658e5fe144cbb532567ab783a3ae0d
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-secret-indexes/original.json", "utf8")).judged)' > .nightferry/check/d20-secret-indexes-original.json
node src/judge/main.ts --target secret-indexes --root .nightferry/check/d20-secret-indexes --sha 21808dedc3658e5fe144cbb532567ab783a3ae0d --rows 1000000 --original .nightferry/check/d20-secret-indexes-original.json --out .nightferry/check/d20-secret-indexes-judged.json
```

**20250710022434\_add-index-for-access-token**, round 2:

```sh
git fetch origin night/d20-token-indexes
git worktree add --detach .nightferry/check/d20-token-indexes c057c5b15e05624ac28450c44900f9fb1fa4b99a
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-token-indexes/original.json", "utf8")).judged)' > .nightferry/check/d20-token-indexes-original.json
node src/judge/main.ts --target token-indexes --root .nightferry/check/d20-token-indexes --sha c057c5b15e05624ac28450c44900f9fb1fa4b99a --rows 1000000 --original .nightferry/check/d20-token-indexes-original.json --out .nightferry/check/d20-token-indexes-judged.json
```

**20250430174352\_email-case-change**, round 2:

```sh
git fetch origin night/d20-user-email-case
git worktree add --detach .nightferry/check/d20-user-email-case 676b74d1399d56a41c747aafeceee45720514e82
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d20/d20-user-email-case/original.json", "utf8")).judged)' > .nightferry/check/d20-user-email-case-original.json
node src/judge/main.ts --target user-email-case --root .nightferry/check/d20-user-email-case --sha 676b74d1399d56a41c747aafeceee45720514e82 --rows 100000 --original .nightferry/check/d20-user-email-case-original.json --out .nightferry/check/d20-user-email-case-judged.json
```

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
