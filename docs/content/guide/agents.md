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

Run builds, tests, typechecks and lint through `fj <cmd>`, for example `fj pnpm test`. Use `fj --light <cmd>` for quick commands. `fj` returns the command's exit code. If your shell may time out, run `fj submit <cmd>`, then `fj wait <id>`. Do not run the same command twice at once.

`fj` is fleetjobs, not Forgejo's CLI. Commands such as `fj version`, `fj auth` and `fj help` do not invoke Forgejo.
```

The package ships the same skill at `skills/fleetjobs/SKILL.md`. Copy it to your agent's skills folder:

```sh
cp -r "$(dirname "$(realpath "$(command -v fj)")")/../skills/fleetjobs" ~/.agents/skills/
```

Run `fj status` after the agent's first build to confirm it queued.

## Commands an agent runs

| Goal | Command |
| --- | --- |
| Run a heavy job and wait | `fj pnpm test` |
| Run a quick lint or single test file | `fj --light pnpm lint` |
| Queue a job without blocking | `fj submit pnpm build` |
| Wait for a submitted job | `fj wait <id>` |
| Inspect the queue as JSON | `fj status --json` |
| Stop a queued or running job | `fj cancel <id>` |

## Read fleetjobs output

A job's stdout and stderr stay separate. Status lines from fleetjobs go to stderr with the `fleetjobs: ` prefix.

```text [stderr]
fleetjobs: started after 42s in queue, limit 20m
fleetjobs: done in 3m10s of 20m (16%)
```

The first prints after a wait. The second prints when a job ran 10 seconds or more, or hit its limit; read that share before raising [`FLEETJOBS_MAX`](/reference/environment). See [Commands](/reference/cli#exit-codes) for exit codes.

## Avoid common traps

- **Stdin is dropped.** A non-empty redirected file warns on stderr and still runs; pipes drop silently. Pass a file path or skip `fj`.
- **Same command twice.** A second identical call in the same folder follows the existing job (edits and variable changes made after it started are not in its result) and prints:

```text [stderr]
The same command already runs or waits here as job <id>; following its output instead of running it twice. Files changed after it started are not in its result.
```

- **Shell timeouts.** Jobs outlive their client. After a timeout or interrupted `fj wait`, run `fj status` and `fj wait <id>` again.
- **Environment scope.** Local jobs get the caller's full environment outside the [night queue](/guide/night); host jobs overlay caller-set non-session variables on the host's environment (see [Runs on a host](/reference/host-runs#environment-variables)).

## Leave these decisions to fleetjobs

- **Placement.** Set `FLEETJOBS_LOCAL=1` or `FLEETJOBS_REMOTE=1` only when a job needs it (see [Environment variables](/reference/environment)).
- **Reruns and mirrors.** Leave host reruns to [Trust](/guide/trust) and mirror deletion to [Runs on a host](/reference/host-runs#mirror-cleanup).

## Next

- [Commands](/reference/cli#exit-codes), every command, flag, and exit code.
- [Troubleshooting](/reference/troubleshooting), causes and fixes for `fleetjobs:` and `fj:` messages.
- [Library API](/reference/api), queue and follow jobs from Node.
