# Morning Report: night t1

> Decide whether to fix credentials and restart 20251021112356\_add-certificate-auto-renewal. It is parked at rewriting after 1 round with 2777 failed writes before and a longest blocked write of 817 ms. The night ended with 0 done, 0 waiting, 1 parked; Tirion failed because no provider is configured.
>
> Summary by nvidia/nemotron-3.5-super-vl-120b-a12b; everything below is computed from the evidence.

**1 migration of 1 was rehearsed: 0 are ready to merge, 0 were safe as they were, 1 is parked.**

What waits for you, most urgent first:

1. Look at **20251021112356\_add-certificate-auto-renewal**, parked at rewriting, after 1 round: Tirion ended failed: Tirion ended failed (exit 1): error: no provider is configured cause: choose primary credentials in this Provider profile's Authentication settings next: store a key with \`tirion auth set \<provider\>\`, or select the variable that holds it in the profile's authentication.primary

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20251021112356\_add-certificate-auto-renewal | hurts | 817 ms | — | 2777 | — | 1 | — | parked |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A dash means not measured.

## What happened to each

### 20251021112356\_add-certificate-auto-renewal

What it did to the running app, on a copy with 1000000 rows:

- create-api-config failed 6 times with 42703 (undefined column) while the migration ran
- update-api-config failed 6 times with 42703 (undefined column) while the migration ran
- create-api-config failed 1383 times with 42703 (undefined column) after the migration
- update-api-config failed 1382 times with 42703 (undefined column) after the migration
- "autoRenewDays equals renewBeforeDays in every API config" could not be checked: 42703 (undefined column), column "autoRenewDays" does not exist
- and 2 more

The rewrite:

- Round 1: there is no evidence of a tested rewrite.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b.

## The night itself

- Begun: 2026-12-19 19:36:11 UTC
- Ended: 2026-12-19 19:45:34 UTC, night over: 0 done, 0 waiting, 1 parked
- Awake: 9 min 23 s, in 1 start of the command
- Longest stretch without a log line: 2 min 4 s
- Process kills it recovered from: 0
- Model fallbacks: 5
- Calls to GitHub that had to be repeated: 0

## How to check it yourself

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
