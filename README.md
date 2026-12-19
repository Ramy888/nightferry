# Nightferry

AI agents that rehearse your database migrations overnight, so your data gets across without stopping traffic.

**Status:** started December 2026 for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). The crew is built and tested with stand-ins for the models, Tirion and GitHub.

## Running a night

```sh
npm run night -- --night d21 --targets certificates,event-outbox [--merge] [--base <ref>] [--rows N]
```

It needs Node 22.18 or later, `tirion`, `gh` (logged in), and these in the environment or in `.env`: `NVIDIA_API_KEY`, `NIGHTFERRY_DATABASE_URL` and `NIGHTFERRY_TEST_DATABASE_URL`. It checks all of that before it starts.

For each target a Scout plans, a Rehearser measures the original, a Rewriter has Tirion rewrite it, the Rehearser measures again, a Skeptic reviews, and a Gatekeeper opens the pull request and waits for SonarQube. A rewrite that fails goes back to the Rewriter with the reasons. Nothing is merged without `--merge`.

The same command continues a night that was stopped or killed. The log and the evidence are in `runs/<night>/`; private state is in `.nightferry/`.

## Built with

- Tirion is the main build tool.
- The agents run on Omega.
- SonarQube Cloud gates every pull request.
- Claude Code is also used, for planning, briefs, code review and repository setup.

## License

[MIT](LICENSE)
