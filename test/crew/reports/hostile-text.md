# Morning Report: night d21

**1 migration of 1 was rehearsed: 0 are ready to merge, 0 were safe as they were, 1 is parked.**

What waits for you, most urgent first:

1. Look at **20261201\_orders**, parked at SonarQube's quality gate, after 1 round: \<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20261201\_orders | hurts | 2100 ms | 12 ms | 0 | 0 | 1 | 5 | parked |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A migration that the judge stopped at its time limit has fewer runs. A dash means not measured.

## What happened to each

### 20261201\_orders

What it did to the running app, on a copy with 1000 rows:

- \<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp
- 1\. one
- \- \[ \] task

The rewrite:

- Round 1 (`aaaaaaaa`, 2 files changed since the start): \<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp
  - It passed the re-rehearsal, the review and the quality gate.

The Skeptic's open remarks:

- \<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp, at "\<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp": \<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp (change: \<img src=x onerror=alert(1)\> \| a \| b \| # Merged `@octocat` fixes `#12` and `acme/app#3,` see `https://evil.example` !\[x\](javascript:1) \`tick\` \*\*bold\*\* gnp)

Planned by planner. Rewrite directed by director, written by Tirion. Reviewed by reviewer.

## The night itself

- Begun: 2026-12-21 22:00:00 UTC
- Ended: 2026-12-21 22:00:00 UTC, night over: 4 done, 0 waiting, 0 parked
- Awake: 0 s, in 1 start of the command
- Longest stretch without a log line: 0 s
- Process kills it recovered from: 0
- Model fallbacks: 0
- Calls to GitHub that had to be repeated: 0

## How to check it yourself

The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:

**20261201\_orders**, round 1:

```sh
git fetch origin night/d21-orders
git worktree add --detach .nightferry/check/d21-orders aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/d21/d21-orders/original.json", "utf8")).judged)' > .nightferry/check/d21-orders-original.json
node src/judge/main.ts --target orders --root .nightferry/check/d21-orders --sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --rows 1000 --original .nightferry/check/d21-orders-original.json --out .nightferry/check/d21-orders-judged.json
```

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
