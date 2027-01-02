---
title: Set up your agents
description: Add fleetjobs to AGENTS.md or install the shipped skill so coding agents queue builds and tests through fj.
navigation.order: 3
icon: i-lucide-bot
---

An agent runs every build and test through `fj`, reads the exit code, and never chooses a host.

## Before you start

- Install `fj` with the [Quick start](/guide/installation).

## Add instructions to AGENTS.md

Paste this block into your project's `AGENTS.md`:

```md [AGENTS.md]
## Builds and tests

Run builds, tests, typechecks and lint through `fj <cmd>`, for example `fj pnpm test`. Use `fj --light <cmd>` for quick commands. Put fleetjobs flags before `<cmd>` and the command's flags after it. `fj` returns the command's exit code. If your shell may time out, run `fj submit <cmd>`, then `fj wait <id>` when you want the result: a submitted job stays in the queue until it runs. Inspect the queue with `fj status --json` and stop a job with `fj cancel <id>`. Do not run the same command twice at once.

`fj` is fleetjobs, not Forgejo's CLI. Commands such as `fj version`, `fj auth` and `fj help` do not invoke Forgejo.
```

The package ships the same instructions as a skill at `skills/fleetjobs/SKILL.md`. Download it:

```sh
mkdir -p ~/.agents/skills/fleetjobs
curl -fsSL https://raw.githubusercontent.com/words-with-agents/fleetjobs/main/skills/fleetjobs/SKILL.md -o ~/.agents/skills/fleetjobs/SKILL.md
```

Run `fj status` after the agent's first build to confirm it queued.

## Read fleetjobs output

A job's stdout and stderr stay separate. A job on a host streams stderr as it runs and prints stdout once its result stands, so stdout holds one run's output even when the job [reruns locally](/guide/trust). Status lines from fleetjobs go to stderr with the `fleetjobs: ` prefix.

While a job is queued, `fleetjobs: job <id> is waiting because <reason>` says why and how many jobs of its lane rank before it now, and `still waits after <time>` repeats that every 5 minutes. Read the latest line: the reason and the count change, and the count is no start order.

```text [stderr]
fleetjobs: started after 42s in queue, limit 20m
fleetjobs: done in 3m10s of 20m (16%)
```

The first prints after a wait. The second prints when a job ran 10 seconds or more, or hit its limit; read that share before raising [`FLEETJOBS_MAX`](/reference/environment). The longest time limit is 2147483 seconds (about 24 days). When the line of a job stopped at its limit adds `This machine showed pressure lately`, with the stalls of the last 5 minutes, the job may only have been slow: rerun it with the `FLEETJOBS_MAX` that line gives.

With `--json` or `--format jsonl`, read the error from stderr when you omit the command or `fj` refuses it or cannot find it. Read `fj cancel --json` errors from stdout. Run `fj status` to check the job ID. See the [CLI reference](/reference/cli#exit-codes) for exit codes.

## Avoid common traps

- **Stdin is dropped.** A non-empty redirected file warns on stderr and still runs; pipes drop silently. Pass a file path or skip `fj`.
- **`flock` around a command.** `fj` already queues jobs. One that waits for a lock holds a slot without working, and a lock file outside the checkout keeps it on this machine.
- **A lock other work shares**, such as one emulator. A lock taken before `fj` stays held while the job queues. Take it inside the job without waiting, and queue again while it is busy:

```sh
until fj flock -n -E 69 /run/lock/emulator.lock ./measure.sh; code=$?; [ $code -ne 69 ]; do sleep 30; done
(exit $code)
```

The second line returns the command's own exit code. `69` stands for a busy lock here: pick a code your command never returns. Each try queues again, and nothing keeps the lock for it, so busier work can win it every time.

- **Same command twice.** A second identical `fj submit` in the same folder, with the same variables set for it, prints only the ID. A second `fj <cmd>` follows that job (later edits are not in its result) and prints, when the job ends:

```text [stderr]
fleetjobs run: ok. 1 info job 8cc19b0140 exited 0.
info The same command already runs or waits here as job 8cc19b0140; following its output instead of running it twice. Files changed after it started are not in its result.
```

- **Shell timeouts.** Jobs outlive their client. Check `fj status` (for agents: this checkout's live jobs first; `--json` shows rows a long queue hides) and resume with `fj wait <id>`.
- **Night jobs.** Use `fj night show <id>` to inspect one job. `fj night run` takes no ID and starts all queued and accepted jobs. Start a job that must not run later with `FLEETJOBS_NIGHT_RUN=1`.
- **Slow lanes.** When the first line of `fj status` ends with `; slow: heavy has <n> queued, the oldest for <time>`, a new job of that lane may wait as long: give your shell that much time, or use `fj submit` and `fj wait`.
- **Environment scope.** Local jobs get the caller's full environment outside the [night queue](/guide/night). A job on a host gets the host's environment plus the variables you set, without session variables such as `HOME` or `SSH_*` ([Runs on a host](/reference/host-runs#environment-variables)).

## Leave these decisions to fleetjobs

- **Placement.** A second job can wait despite free machine memory if the shared slice lacks room. See [Limits](/guide/placement#limits). Set `FLEETJOBS_LOCAL=1` or `FLEETJOBS_REMOTE=1` only when a job needs it (see [Environment variables](/reference/environment)).
- **Reruns and mirrors.** Leave host reruns to [Trust](/guide/trust) and mirror deletion to [Runs on a host](/reference/host-runs#mirror-cleanup).

## Next

- [Commands](/reference/cli#exit-codes), every command, flag, and exit code.
- [Troubleshooting](/reference/troubleshooting), causes and fixes for `fleetjobs:` and `fj:` messages.
- [Library API](/reference/api), queue and follow jobs from Node.
