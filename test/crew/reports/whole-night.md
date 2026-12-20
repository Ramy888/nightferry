# Morning Report: night d21

**4 migrations of 4 were rehearsed: 1 is ready to merge, 1 was safe as it was, 1 is parked, 1 had the pull request closed.**

What waits for you, most urgent first:

1. Merge [pull request 5](https://github.com/acme/app/pull/5): **20261201\_orders**.
2. Sign the destructive step `target/orders/contract/20270101_drop-old.ts` on the branch `night/d21-orders`. It drops: `ALTER TABLE "orders" DROP COLUMN "a"`. Nothing runs it; that is for a person to do, once no release needs the old shape.
3. Look at **20261201\_events**, parked at rewriting, after 2 rounds: Tirion changed nothing
4. Decide about **20261201\_users**: pull request 5 passed every check and was closed without merging.

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20261201\_orders | hurts | 2100 ms | 12 ms | 5 | 0 | 2 | [5](https://github.com/acme/app/pull/5) | ready to merge |
| 20261201\_labels | safe | 8 ms | — | 0 | — | — | — | safe as it was |
| 20261201\_events | hurts | 700 ms | — | 0 | — | 2 | [5](https://github.com/acme/app/pull/5) | parked |
| 20261201\_users | hurts | 800 ms | 12 ms | 0 | 0 | 1 | 5 | pull request closed without merging |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A migration that the judge stopped at its time limit has fewer runs. A dash means not measured.

## What happened to each

### 20261201\_orders

What it did to the running app, on a copy with 1000 rows:

- writer-1 failed 4 times with 42703
- writer-2 failed 4 times with 42703
- writer-3 failed 4 times with 42703
- writer-4 failed 4 times with 42703
- writer-5 failed 4 times with 42703
- and 2 more

The rewrite:

- Round 1 (`aaaaaaaa`, 2 files changed since the start): Added the new column beside the old one.
  - Sent back by the re-rehearsal: insert-item was blocked for 900 ms
- Round 2 (`bbbbbbbb`, 2 files changed since the start): Added the new column beside the old one.
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- target/a.ts, at "const a = 1;": the name lies (change: Name it after what it holds.)

Planned by planner. Rewrite directed by director, written by Tirion. Reviewed by reviewer.

### 20261201\_labels

The judge found nothing against it on a copy with 1000 rows.

Planned by planner.

### 20261201\_events

What it did to the running app, on a copy with 1000 rows:

- insert-item was blocked

The rewrite:

- Round 1 (`cccccccc`, 2 files changed since the start): Added the new column beside the old one.
  - Sent back by SonarQube's quality gate: new\_coverage is 41
- Round 2: there is no evidence of a tested rewrite.

Planned by planner. Rewrite directed by director, written by Tirion. Reviewed by reviewer.

### 20261201\_users

What it did to the running app, on a copy with 1000 rows:

- insert-item was blocked

The rewrite:

- Round 1 (`dddddddd`, 2 files changed since the start): Added the new column beside the old one.
  - It passed the re-rehearsal, the review and the quality gate.

Planned by planner. Rewrite directed by director, written by Tirion. Reviewed by reviewer.

## The night itself

- Begun: 2026-12-21 22:00:00 UTC
- Ended: 2026-12-22 00:06:00 UTC, night over: 4 done, 0 waiting, 0 parked
- Awake: 2 h 6 min, in 1 start of the command
- Longest stretch without a log line: 1 h 35 min
- Process kills it recovered from: 0
- Model fallbacks: 1
- Calls to GitHub that had to be repeated: 1

## How to check it yourself

The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:

**20261201\_orders**, round 2:

```sh
git fetch origin night/d21-orders
git worktree add --detach .nightferry/check/d21-orders bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d21/d21-orders/original.json", "utf8")).judged)' > .nightferry/check/d21-orders-original.json
node src/judge/main.ts --target orders --root .nightferry/check/d21-orders --sha bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb --rows 1000 --original .nightferry/check/d21-orders-original.json --out .nightferry/check/d21-orders-judged.json
```

**20261201\_users**, round 1:

```sh
git fetch origin night/d21-users
git worktree add --detach .nightferry/check/d21-users dddddddddddddddddddddddddddddddddddddddd
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d21/d21-users/original.json", "utf8")).judged)' > .nightferry/check/d21-users-original.json
node src/judge/main.ts --target users --root .nightferry/check/d21-users --sha dddddddddddddddddddddddddddddddddddddddd --rows 1000 --original .nightferry/check/d21-users-original.json --out .nightferry/check/d21-users-judged.json
```

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
