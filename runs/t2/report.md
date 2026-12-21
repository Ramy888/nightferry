# Morning Report: night t2

> Decide first: merge pull request 16 for 20251021112356\_add-certificate-auto-renewal, ready to merge, and sign the destructive step on night/t2-certificates once no release needs the old shape. Worth knowing: longest blocked write fell from 940 ms to 13 ms; failed writes after are 0; nothing runs the destructive step itself.
>
> Summary by nvidia/nemotron-3.5-super-vl-120b-a12b; everything below is computed from the evidence.

**1 migration of 1 was rehearsed: 1 is ready to merge, 0 were safe as they were, 0 are parked.**

What waits for you, most urgent first:

1. Merge [pull request 16](https://github.com/Ramy888/nightferry/pull/16): **20251021112356\_add-certificate-auto-renewal**.
2. Sign the destructive step `target/certificates/contract/20251121000000_drop-auto-renew-days.ts` on the branch `night/t2-certificates`. It drops: `DROP TRIGGER IF EXISTS "sync_renew_before_days" ON "${TableName.PkiApiEnrollmentConfig}"`; `DROP FUNCTION IF EXISTS sync_renew_before_days()`; `ALTER TABLE "${TableName.PkiApiEnrollmentConfig}" DROP COLUMN IF EXISTS "autoRenewDays"`. Nothing runs it; that is for a person to do, once no release needs the old shape.

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20251021112356\_add-certificate-auto-renewal | hurts | 940 ms | 13 ms | 2791 | 0 | 1 | [16](https://github.com/Ramy888/nightferry/pull/16) | ready to merge |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A dash means not measured.

## What happened to each

### 20251021112356\_add-certificate-auto-renewal

What it did to the running app, on a copy with 1000000 rows:

- create-api-config failed 6 times with 42703 (undefined column) while the migration ran
- update-api-config failed 6 times with 42703 (undefined column) while the migration ran
- create-api-config failed 1391 times with 42703 (undefined column) after the migration
- update-api-config failed 1388 times with 42703 (undefined column) after the migration
- "autoRenewDays equals renewBeforeDays in every API config" could not be checked: 42703 (undefined column), column "autoRenewDays" does not exist
- and 2 more

The rewrite:

- Round 1 (`db73a5f2`, 13 files changed since the start): The rewritten certificates migration now runs while the app is serving traffic, and the repo's own judge found nothing against it at 1,000,000 rows over 3 runs. That covers failed writes in either release, lost rows, missing schema and blocked time. I ran the judge through a temporary test, since deleted. Its output didn't show the exact blocked time, only that it stayed within the limit: 250 ms, …
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/certificates/migrations/20251021112356\_add-certificate-auto-renewal.ts, at "Every step can be repeated, so a migration that was interrupted starts again from the top.": Migration designed idempotently - backfill can resume after interruption via re-run

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-lightning-30b-a3b.

## The night itself

- Begun: 2026-12-19 19:56:38 UTC
- Ended: 2026-12-19 20:27:51 UTC, night over: 0 done, 1 waiting, 0 parked
- Awake: 31 min 13 s, in 1 start of the command
- Longest stretch without a log line: 10 min 1 s
- Process kills it recovered from: 0
- Model fallbacks: 6
- Calls to GitHub that had to be repeated: 0

## How to check it yourself

The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:

**20251021112356\_add-certificate-auto-renewal**, round 1:

```sh
git fetch origin night/t2-certificates
git worktree add --detach .nightferry/check/t2-certificates db73a5f227eba0deb204807d1a547f83765cf5de
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/t2/t2-certificates/original.json", "utf8")).judged)' > .nightferry/check/t2-certificates-original.json
node src/judge/main.ts --target certificates --root .nightferry/check/t2-certificates --sha db73a5f227eba0deb204807d1a547f83765cf5de --rows 1000000 --original .nightferry/check/t2-certificates-original.json --out .nightferry/check/t2-certificates-judged.json
```

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
