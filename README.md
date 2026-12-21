# Nightferry

Nightferry is a crew of agents that rehearses a repository's database migrations overnight, on a production-sized copy with live writers. It has Tirion rewrite the ones that hurt the running application, rehearses again, and merges nothing until the rehearsal and SonarQube's quality gate both pass. In the morning a person reads one report and signs whatever destroys data.

It was started in December 2026 for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift).

## Pull the plug

This test needs Docker and Node 22.18 or later, and no API key. From a clean clone:

```sh
docker compose up -d --wait
npm ci
npm run plug-test
```

It fills an event outbox table with made-up rows, three in four without an `eventId`, and starts a small night that fills them in batches while the app's writers keep writing. It kills that night with `kill -9` in the middle of a batch, starts it again, and proves from the database that it went on at the next batch and that no row was written twice. No model takes part.

How it is proved ([`src/plug/`](src/plug/)):

- A lock holds one `UPDATE` half-way, so the kill always lands inside a batch that is not committed.
- Each batch and the record of its progress are [one transaction](src/backfill/backfill.ts). A batch that was cut off leaves neither rows nor progress.
- [Triggers](src/plug/database.ts) record every row the backfill writes and every batch it commits, and which night did it. The [proof](src/plug/proof.ts) is read from those tables, not from the log.

The last lines are the proof. Each claim is marked `ok` or `FAIL`, with the SQL that answers it below. They cover the number of kills, the batches before and after, where the work resumed, how the last night ended, rows written, rows written more than once, rows still empty, and errors of the app's writers. `the work survived kill -9` means that every claim holds; only then is the exit code 0. The log is kept in `runs/plug/`.

To pull the plug yourself:

```sh
npm run plug-test -- --by-hand
```

It goes slower and prints the `kill -9 <pid>` to run in another terminal. Wait for a few batches, run it, then give the same command again: it continues and prints the proof.

| Option | Meaning |
| --- | --- |
| `--rows N` | Rows in the table, 100 to 5,000,000; 200,000 by default |
| `--pause MS` | Pause between batches; 20 ms by default, 1000 by hand |
| `--reset` | With `--by-hand`: start over instead of continuing |
| `--keep` | Keep the database afterwards, to run the SQL yourself |
| `--database NAME` | `nf_plug` by default; only `nf_plug` and `nf_plug_*` are accepted |

The default address is `postgres://postgres@127.0.0.1:55433/postgres`, the Postgres of [`compose.yaml`](compose.yaml). It has no password, listens only on this machine, keeps its data in memory and loses it when stopped. To use your own, set `NIGHTFERRY_DATABASE_URL` in the shell (this command does not read `.env`) to a role that may create databases. The test drops and creates the database it is named for.

## A real night

On the night of December 20 the crew ran for 10 hours 7 minutes without anyone touching it, from 18:13 to 04:20 UTC. It rehearsed 20 migrations, merged 16 rewrites, found 3 safe as they were and parked 1. The longest time a write was blocked fell from 26,448 ms to 18 ms in `certificate-order-id`, and the rewrites took the app's failed writes from 18,687 to 0. Eight destructive steps wait on their branches for a person to sign.

The parked one is `token-auth-method`. Its pull request ([#44](https://github.com/Ramy888/nightferry/pull/44)) failed CI on one of the judge's tests, so SonarQube Cloud never analysed it. The Gatekeeper waited 30 minutes for a verdict twice, then parked it unmerged.

The [log](runs/n1/night.log) has a UTC time on every line. The [Morning Report](runs/n1/report.md) says what went wrong too. The other folders in `runs/` are the dress runs before it, with merging turned off except for `m1`.

## Run a night

```sh
npm run night -- --night d21 --targets certificates,event-outbox
```

| Option | Meaning |
| --- | --- |
| `--night` | The night's name, 1 to 12 of a-z and 0-9 |
| `--targets` | One or more of [the twenty](#the-twenty-migrations), separated by commas |
| `--merge` | Merge what passed. Off by default: the pull request then waits for you |
| `--base <ref>` | Where the branches start; `origin/main` by default |
| `--rows N` | Rows to seed each copy with, at least 1000; 1,000,000 by default, 100,000 for `certificate-policy-rename` and `user-email-case` |

These go in the environment or in `.env`, which git ignores:

| Variable | What it is for |
| --- | --- |
| `NIGHTFERRY_DATABASE_URL` | The Postgres where copies are made, migrated and measured. The role must be able to create and drop databases |
| `NIGHTFERRY_TEST_DATABASE_URL` | The Postgres that the project's tests use, which every rewrite must pass |
| `NVIDIA_API_KEY` | The models of the Scout, Rewriter, Skeptic and Reporter |
| `TIRION_BUILD_PROVIDER_PROFILE` | The provider profile Tirion uses. Not needed when Tirion's own settings name one |
| `TIRION_BUILD_BASE_MODEL` | The model Tirion uses with that profile. Not needed when Tirion's own settings name one |

Use a Postgres that holds nothing you need. You also need `gh`, logged in to an account that may push to `origin`, and `tirion`, with access to a model through its own settings or the two `TIRION_BUILD_` variables: keys in the environment are not passed on to it. [First checks](src/crew/preflight.ts) look at Node, Postgres, both programs, GitHub's login, that the model key is set and that SonarQube's project can be read, and start nothing if one fails. When all of that is well, they send one small request through Tirion, started as for a rewrite, to see that its provider works. They do not try the crew's own models.

Even without `--merge`, a rewrite that passes the rehearsal and the review is pushed to `night/<night>-<target>` and gets a pull request, because the quality gate judges pull requests.

The same command continues a night that was stopped or killed. Ctrl-C ends it after the current stage.

### The Morning Report

The night ends by writing `runs/<night>/report.md`, beside `night.log` and a folder of evidence for each migration. Private state stays in `.nightferry/`. The report holds:

- what waits for you, most urgent first: pull requests to merge, destructive steps to sign, migrations that were parked and why;
- a table of every migration, with the longest blocked write and the failed writes before and after;
- what each round changed and why it was sent back, and the Skeptic's open remarks;
- the night itself: duration, kills it recovered from, model fallbacks;
- the commands to judge each rewrite again yourself.

[This is the report](runs/n1/report.md) of the night of December 20, and [its log](runs/n1/night.log). To write a night's report again from its files:

```sh
npm run report -- --night n1
```

## The crew

| Agent | Owns | Who decides | Hands over |
| --- | --- | --- | --- |
| Supervisor | The order of stages, 3 attempts per stage, 4 rounds per migration, recovery after a kill | Code | Each stage to its agent; parks what does not get through |
| Scout | What the migration locks and which of the app's statements it breaks | Model; code refuses quotes that are not in the source | The plan, by way of the Rehearser, to the Rewriter |
| Rehearser | Measuring the original; then checking the changed files, typecheck, tests and measuring the rewrite | Code | A hurting original to the Rewriter; a safe rewrite to the Skeptic, any other back to the Rewriter |
| Rewriter | How the migration is rewritten | Model; Tirion writes the code | A commit to the Rehearser |
| Skeptic | What measuring cannot see, such as weakened tests | Model; code refuses findings that name no change, drops those whose quote is not in the file, and lets it send a migration back once | The rewrite to the Gatekeeper, or findings to the Rewriter |
| Gatekeeper | The pull request, SonarQube's verdict and the merge | Code | A failed gate to the Rewriter; a passed one to you, or merged with `--merge` |
| Reporter | The Morning Report | Code writes the report; a model adds at most 80 words above it, refused if a number is not in the report | The report to you |

An original that is safe as it is needs no rewrite, and the later stages have nothing to do.

The [judge](src/judge/decide.ts) measures three runs by default, each on a fresh copy. It calls a migration safe only when nothing speaks against it: no failed or lost write, no lost row, no missing or destroyed part of the schema, and a longest blocked write (median of the runs) within 250 ms or three times the baseline, whichever is more. The app's present and next release also write side by side after the migration. A migration still running after five minutes is stopped and judged to hurt, without further runs under load.

The [models](src/crew/models.ts), in fallback order:

1. `nvidia/nemotron-3-ultra-550b-a55b`
2. `nvidia/nemotron-3.5-super-vl-120b-a12b`
3. `nvidia/nemotron-3.5-lightning-30b-a3b`

Ultra and Super think on a budget of 3,000 tokens and Lightning does not think, because without a limit a model can spend its whole answer on thinking.

A model that is busy or out of reach is asked again for about ten minutes before the next one takes over. A refused key does not fall back. Tirion uses the model of its own settings, or the one its variables name.

## What it will not do

- **Let Tirion change what it likes.** It may edit only the target's own folder and `test/target/` ([`scope.ts`](src/crew/scope.ts)). A hook refuses other edits, and every command that asks for permission except the typecheck and the tests ([`approve.ts`](src/crew/approve.ts)). A command inside Tirion's own sandbox can still write elsewhere in the worktree, so the files of the commit are checked again before anything is pushed ([`measure.ts`](src/crew/measure.ts)).
- **Let a rewrite move the bar.** The judge, the frozen originals in [`test/judge/originals/`](test/judge/originals/), and the target's writers, seed and earlier migrations are outside what may change ([`scope.ts`](src/crew/scope.ts)). The judge runs from the checkout you started, not from the rewrite.
- **Give children secrets.** Variables named like a key, token, secret or password are removed for Tirion, the tests and the judge; only `git` and `gh` keep GitHub's token ([`child-env.ts`](src/crew/child-env.ts)). The database addresses are passed on, because the tests and the judge need them, so do not put a valuable password in one.
- **Publish them.** Known secrets, database addresses, host names and absolute paths are replaced in the log, the evidence and the pull request's text ([`scrub.ts`](src/crew/scrub.ts)).
- **Take silence for a pass.** A gate that gives no answer in time, or answers for another commit, is not a pass ([`gate.ts`](src/sonar/gate.ts)). An agent's word does not finish a stage; evidence does ([`night.ts`](src/night/night.ts)).
- **Merge anything but what was judged.** The merge names the exact commit and is refused if the branch has moved. Pushes are never forced ([`repo.ts`](src/crew/repo.ts)).
- **Destroy data.** The judge refuses a rewrite that drops part of the schema or loses rows ([`decide.ts`](src/judge/decide.ts)). A destructive step is only written down, in the target's `contract/` folder, and the report lists it for a person to sign ([`contract.ts`](src/crew/contract.ts)). Nothing runs it.

## The twenty migrations

| Target | Upstream's migration | What it does |
| --- | --- | --- |
| [`event-outbox`](target/event-outbox/README.md) | `20261119230000_event-outbox-require-event-id` | Fills `eventId`, makes it required, drops `idempotencyKey` |
| [`certificates`](target/certificates/README.md) | `20251021112356_add-certificate-auto-renewal` | Renames a column; adds renewal columns, foreign keys and indexes |
| [`certificate-ca-version`](target/certificate-ca-version/README.md) | `20240802181855_ca-cert-version` | Lets an authority renew its certificate; every issued certificate names the one that signed it |
| [`certificate-expiry-index`](target/certificate-expiry-index/README.md) | `20260316124623_certificate-cleanup` | Adds an index on the expiry date and a table of clean-up settings |
| [`certificate-key-usages`](target/certificate-key-usages/README.md) | `20240910070128_add-pki-key-usages` | Records on templates and certificates what a key may be used for; updates every certificate twice |
| [`certificate-null-usages`](target/certificate-null-usages/README.md) | `20260831165247_certificates-remove-null-extended-key-usages` | Takes empty elements out of the lists of extended key usages |
| [`certificate-order-id`](target/certificate-order-id/README.md) | `20260824173418_add-certificate-order-id` | Gives every certificate an order, shared along a chain of renewals |
| [`certificate-policy-rename`](target/certificate-policy-rename/README.md) | `20260112182952_rename-certificate-template-to-certificate-policy` | Renames the table of templates to policies, and the column that names one |
| [`certificate-project`](target/certificate-project/README.md) | `20250429203304_certificates-ca-relation-removal` | Ties certificates to a project; makes the authority optional |
| [`certificate-request-index`](target/certificate-request-index/README.md) | `20260608123213_add-certificate-requests-certificate-id-index` | Adds five indexes on two tables |
| [`folder-index`](target/folder-index/README.md) | `20250319134021_recursive-folder-index` | Adds an index on a folder's parent and name |
| [`metadata-certificate`](target/metadata-certificate/README.md) | `20260227211617_add-certificate-to-resource-metadata` | Lets certificates and their requests have metadata, with two foreign keys and two indexes |
| [`secret-indexes`](target/secret-indexes/README.md) | `20240522225402_secrets-index-on-folder-id-user-id` | Adds an index on a secret's folder and user |
| [`secret-version-actor`](target/secret-version-actor/README.md) | `20250305131152_add-actor-id-to-secret-versions-v2` | Records who wrote each version, with two foreign keys |
| [`secret-version-folder-index`](target/secret-version-folder-index/README.md) | `20241213122320_add-index-for-secret-version-v2-folder` | Adds an index on the folder |
| [`secret-version-redaction`](target/secret-version-redaction/README.md) | `20260205204147_redact-secret-version-values` | Adds redaction columns, two foreign keys and an index |
| [`token-auth-method`](target/token-auth-method/README.md) | `20241014084900_identity-multiple-auth-methods` | Records on each token how its identity logged in; deletes the tokens of identities without a login method |
| [`token-indexes`](target/token-indexes/README.md) | `20250710022434_add-index-for-access-token` | Adds two indexes; upstream took out `CONCURRENTLY` before it shipped |
| [`token-sub-organization`](target/token-sub-organization/README.md) | `20251127192155_adds-sub-organization-id-to-identity-access-tokens` | Ties a token to a sub-organization, with a foreign key |
| [`user-email-case`](target/user-email-case/README.md) | `20250430174352_email-case-change` | Puts emails and usernames in lower case; adds an index on the lower-case username |

All twenty come from [Infisical](https://github.com/Infisical/infisical), from outside its `ee/` folders, under the MIT licence ([copy](target/certificates/LICENSE)). Since the night of December 20, sixteen targets' folders hold the crew's rewrites; upstream's originals are in [`test/judge/originals/`](test/judge/originals/). Each is a slice of that project's schema and code, filled with made-up rows; none of its users' data is here. The targets' READMEs name the commits, what was adapted, and what could not be confirmed about the real schema.

## Limits

- Postgres only.
- It works on these twenty targets, which were prepared for it: a seed, the app's writes and the checks were made separately for each. It cannot be pointed at any repository yet.
- Only `certificates` and `event-outbox` have application code of their own. The other eighteen are rehearsed by their migration and the app's SQL statements alone.
- The copies are production-sized in rows, not copies of production: made-up data, on your hardware, with a few writers. A migration judged safe here is not proven safe on another database. For example, `certificate_requests` is partitioned upstream and a plain table here.
- The migrations of a night are handled one after another.
- While it waits for SonarQube's verdict, the Gatekeeper does not look at CI. When CI fails there is no analysis, so it waits out its time limit before it parks the migration.
- It is tied to GitHub and SonarQube Cloud. The project's results must be readable without a token, and the analysis itself runs in [CI](.github/workflows/ci.yml).
- The tests use stand-ins for the models, Tirion and GitHub.

## Built with

- Tirion is the main build tool. During a night it also writes the rewrites.
- The agents run on Omega (`@future-agi/omega-core`). Used are its runtime and tools (`createOmega`, `tool`), its durable runs kept in SQLite (`DurableRunController`, `DurableRunWorker`, `SqliteDurableRunStore`), and its model providers with retries and fallbacks.
- SonarQube Cloud gates every pull request.
- Claude Code is also used, for planning, briefs, code review and repository setup.
- The models are reached through NVIDIA's API.

## License

[MIT](LICENSE). The code taken from Infisical keeps its own [MIT licence](target/event-outbox/LICENSE).
