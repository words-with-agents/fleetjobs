---
title: For agents
description: What a coding agent runs, reads and decides when fleetjobs queues its builds and tests, with a prompt to paste into AGENTS.md.
navigation.order: 8
icon: i-lucide-bot
---

An agent runs every build and test through `fj`, and fleetjobs picks the machine. The agent reads an exit code and never chooses a host.

If `fj` is not available, [install fleetjobs](/guide/installation) before adding the instructions below.

## Paste this into AGENTS.md

```md [AGENTS.md]
## Builds and tests

Run builds, tests, typechecks and lint through `fj <cmd>`, for example `fj pnpm test`. Use `fj --light <cmd>` for quick commands. `fj` returns the command's exit code. If your shell may time out, run `fj submit <cmd>`, then `fj wait <id>`. Do not run the same command twice at once.

`fj` is fleetjobs, not Forgejo's CLI. Commands like `fj auth list` do not invoke Forgejo.
```

The package ships the same instructions as a skill, at `skills/fleetjobs/SKILL.md`. Copy it into the folder your agent reads skills from.

## What to run

| Goal | Command |
| --- | --- |
| Run and wait | `fj pnpm test` |
| Run a quick command | `fj --light pnpm lint` |
| Queue and carry on | `fj submit pnpm build` |
| Wait for it later | `fj wait <id>` |
| See the queue | `fj status --json` |
| Stop a job | `fj cancel <id>` |

Output of the job goes to stdout and stderr as it would without `fj`. fleetjobs' own lines, such as why a job waits, go to stderr. A job that waited in the queue starts with `fleetjobs: started after 42s in queue, limit 20m`. A job that ran 10 seconds or more, or hit its limit, ends with `fleetjobs: done in 3m10s of 20m (16%)`; read that share before you raise `FLEETJOBS_MAX`. `fj submit` prints only the job id on stdout.

A job that runs here gets the whole environment of the `fj` call that started it, except in the [night queue](/guide/night#review-it), which keeps only a few variables. A job on a host gets only [the variables its caller set](/guide/placement#which-jobs-may-leave).

Stdin is not passed to the job. `fj` warns when stdin is redirected from a non-empty file, but does not check pipes. If the command needs input, pass it a file path or run it without `fj`.

## What the exit code means

These are outcomes fleetjobs can report. The command can return the same codes, so read fleetjobs' messages on stderr to tell them apart.

| Code | Meaning | What to do |
| --- | --- | --- |
| `0` | The call succeeded | Go on |
| `1` | A fleetjobs command failed, such as an unknown job id | Read the message |
| `2` | The invocation is wrong | Read the `fix:` line. The same call gives the same result |
| `64` | `fleetjobs` refuses the command, such as `pnpm store prune` | Do not run it through `fj`. The disk timer prunes the stores |
| `74` | The command passed on a host, but its files did not come back intact | Check the copy-back diagnostic |
| `75` | Nobody waited for the job, so it left the queue | Run it again |
| `124` | The job passed its time limit, `FLEETJOBS_MAX` | Find out why it hangs, or raise the limit once |
| `127` | The command was not found. If the job must run here, `fj` can return this before queueing it | Check the command name and `PATH` |
| `130` | The job was cancelled | None |
| `137` | The job may have been killed for memory or forcibly stopped after a local timeout | Only check the [night queue](/guide/night) if fleetjobs reports that it queued the job |

## Decisions that belong to fleetjobs

- Where the job runs. Do not set `FLEETJOBS_LOCAL` or `FLEETJOBS_REMOTE` unless a task needs the job on this machine or on a host.
- Whether to run a job twice. A second identical call from the same folder follows the first job, and says so. Files changed after the first started, and variables the second call set differently, are not in its result.
- Whether to believe a remote failure. See [Trust](/guide/trust).
- When a host's copies of your checkout go. A host deletes the mirrors in `~/overflow/mirror` unused for three days, or the least recently used when its disk runs low. See [Mirrors on the host's disk](/guide/hosts#mirrors-on-the-hosts-disk).

A job survives its client. If your tool call times out, the job is still running: `fj status` shows it and `fj wait <id>` returns its exit code. In a program, use [the library](/reference/api).
