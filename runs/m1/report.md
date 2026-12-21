# Morning Report: night m1

> Decide whether to accept the night's single migration as complete. 20250319134021\_recursive-folder-index is merged via pull request 39 after its longest blocked write fell from 923 ms to 2 ms against a 250 ms bound; 0 failed writes before and after. The night lasted 11 min 7 s with 1 done, 0 waiting, 0 parked.
>
> Summary by nvidia/nemotron-3.5-super-vl-120b-a12b; everything below is computed from the evidence.

**1 migration of 1 was rehearsed: 0 are ready to merge, 0 were safe as they were, 0 are parked, 1 is merged.**

Nothing waits for you.

## Every migration

| Migration | Verdict before | Longest blocked write before | after | Failed writes before | after | Rounds | Pull request | State |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 20250319134021\_recursive-folder-index | hurts | 923 ms | 2 ms | 0 | 0 | 1 | [39](https://github.com/Ramy888/nightferry/pull/39) | merged |

The longest blocked write is the median of the judge's runs; failed writes are added up over all of them. A migration that the judge stopped at its time limit has fewer runs. A dash means not measured.

## What happened to each

### 20250319134021\_recursive-folder-index

What it did to the running app, on a copy with 1000000 rows:

- update-folder was blocked for 923 ms (median of 3 runs), over the bound of 250 ms; writes waited on secret\_folders (ShareLock)

The rewrite:

- Round 1 (`af6e2e90`, 3 files changed since the start): I rewrote the folder-index migration so it builds and drops the index without blocking the app's writes. \`npm run typecheck\` and \`npm test\` both pass (1185 tests). I haven't re-run the load measurement that gave 923 ms, because that isn't one of the commands I may run. \*\*Migration\*\* - \`up\` builds the index with \`CREATE INDEX CONCURRENTLY\` through \`ensureIndex\`, and \`down\` uses \`DROP INDEX CONCURR…
  - It passed the re-rehearsal, the review and the quality gate.

Planned by nvidia/nemotron-3.5-super-vl-120b-a12b. Rewrite directed by nvidia/nemotron-3.5-super-vl-120b-a12b, written by Tirion. Reviewed by nvidia/nemotron-3.5-super-vl-120b-a12b.

## The night itself

- Begun: 2026-12-20 13:25:16 UTC
- Ended: 2026-12-20 13:36:23 UTC, night over: 1 done, 0 waiting, 0 parked
- Awake: 11 min 7 s, in 1 start of the command
- Longest stretch without a log line: 3 min 45 s
- Process kills it recovered from: 0
- Model fallbacks: 3
- Calls to GitHub that had to be repeated: 0

## How to check it yourself

The judge measures each rewrite again, from the top folder of this repository and with `NIGHTFERRY_DATABASE_URL` set:

**20250319134021\_recursive-folder-index**, round 1:

```sh
git fetch origin night/m1-folder-index
git worktree add --detach .nightferry/check/m1-folder-index af6e2e9025bade2e7a425d3a535fcba3d971788f
node -p 'JSON.stringify(JSON.parse(fs.readFileSync("runs/m1/m1-folder-index/original.json", "utf8")).judged)' > .nightferry/check/m1-folder-index-original.json
node src/judge/main.ts --target folder-index --root .nightferry/check/m1-folder-index --sha af6e2e9025bade2e7a425d3a535fcba3d971788f --rows 1000000 --original .nightferry/check/m1-folder-index-original.json --out .nightferry/check/m1-folder-index-judged.json
```

The plug test kills a backfill half-way and proves that it goes on where it stopped:

```sh
npm run plug-test
```
