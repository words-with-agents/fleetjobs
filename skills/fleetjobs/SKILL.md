---
name: fleetjobs
description: Use when you run a build, test, typecheck or lint that takes more than a few seconds, when a command fails with "fleetjobs:" or exit 75, or when another agent's job holds the machine. fleetjobs queues the command and runs it on whichever machine finishes it first.
---

# Run builds and tests through fj

Many agents share one machine. `fj` puts your command in a queue and runs it where there is room, so you don't slow the others and they don't slow you. It returns the command's own exit code.

1. Run the command as `fj <cmd>`, for example `fj pnpm test` or `fj pnpm build`. Output streams as the job runs. Add `--light` for a quick command such as lint or a single test file: `fj --light pnpm lint`.
2. If your shell may give up before the job ends, queue it and come back:
   - `fj submit <cmd>` prints a job id and returns at once.
   - `fj wait <id>` waits and returns the exit code. Run it again if it was interrupted: the job keeps running without it.
3. Read the exit code. `0` passed. These codes come from fleetjobs, not from your command:
   - `2`: the invocation is wrong. Read the `fix:` line.
   - `64`: it refuses the command (`pnpm store prune` is never a queued job).
   - `75`: the job was dropped because nobody waited for it in time. Run it again.
   - `124`: the job passed its time limit. Find out why it hangs before you raise `FLEETJOBS_MAX`.
   - `130`: the job was cancelled.
   - `137`: the job was killed for memory twice and is queued for the night.

   Any other code is your command's own failure.
4. To see the queue, run `fj status`, or `fj status --json` for the records. To stop a job, run `fj cancel <id>`.

Do not:

- Run the same command twice at once to speed it up. A second identical call from the same directory follows the first job. Files you changed after it started are not in its result.
- Start a dev server or watcher through `fj` expecting it to queue. It runs at once, outside the queue, under a time limit.
- Raise `FLEETJOBS_MAX` for a job that hangs, or before you have read the `done in … of … (n%)` line it prints: a job well under its limit needs another fix. The limit is 1200 seconds, 300 for `--light`, and `FLEETJOBS_MAX=0` removes it.

A job may run on another machine and its files come back when it ends. It gets the variables you set for it; one whose name looks like a secret, such as `NPM_TOKEN` or `API_KEY`, keeps the job here. Set `FLEETJOBS_LOCAL=1` to keep a job here. On the other machine your checkout's copy lives in `~/overflow/mirror<checkout path>`, and that machine deletes copies unused for three days, or the least recently used when its disk runs low: leave them to it. If a job was killed twice for memory, it is queued for the night: `fj night list` shows it, and `fj night reject <id>` cancels it.
