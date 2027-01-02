---
name: fleetjobs
description: Use when you run a build, test, typecheck or lint that takes more than a few seconds, when a command fails with "fleetjobs:" or exit 75, or when another agent's job holds the machine. fleetjobs queues the command and runs it on whichever machine finishes it first.
---

# Run builds and tests through fj

`fj` is fleetjobs, not Forgejo's CLI: `fj version`, `fj auth` and `fj help` are not Forgejo commands here. If a job must run here and its command is not found, `fj` exits 127 before queueing.

Many agents share one machine. `fj` puts your command in a queue and runs it where there is room, so you don't slow the others and they don't slow you.

1. Run the command as `fj <cmd>`, for example `fj pnpm test` or `fj pnpm build`. Output streams as the job runs; a job on a host prints its stdout when it ends. Put fleetjobs flags before the command. In `fj pnpm test --json`, `--json` goes to `pnpm`. Add `--light` for a quick command such as lint or a single test file: `fj --light pnpm lint`.
2. If your shell may give up before the job ends, queue it and come back:
   - `fj submit <cmd>` prints a job id and returns at once. The job stays in the queue until it runs, so run `fj wait <id>` whenever you want the result, within a day of its end. A plain `fj <cmd>` whose shell gave up leaves the queue with exit `75` after 10 minutes unless `fj wait <id>` picks it up. A job that already runs is never dropped.
   - `fj wait <id>` waits and returns the exit code. Run it again if it was interrupted: the job keeps running without it.
3. Read the exit code and fleetjobs' messages on stderr. `0` means the call succeeded. A nonzero code can come from the command or from fleetjobs, even when it matches one of these fleetjobs outcomes:
   - `1`: a fleetjobs call failed, for example `fj wait` with an unknown job ID. Read the diagnostic.
   - `2`: the invocation is wrong. Read the `fix:` line if present.
   - `64`: fleetjobs refuses the command, such as `pnpm store prune` without `FLEETJOBS_MAINTENANCE` set.
   - `74`: the command passed on a host, but its files did not come back intact. The line names the file or the error.
   - `75`: the job left the queue because nobody waited for it: 10 minutes for `fj <cmd>`, a day for `fj submit`. Run it again.
   - `124`: the job passed its time limit. If fleetjobs says `This machine showed pressure lately`, with the stalls of the last 5 minutes, the job may only have been slow: rerun it with the `FLEETJOBS_MAX` that line gives. Otherwise find out why it hangs before you raise `FLEETJOBS_MAX`.
   - `127`: the command was not found. Check its name and `PATH`.
   - `130`: the job was cancelled, or stopped with the session that started it (stderr says `was stopped from outside`). Run it again if you still need it.
   - `137`: the job may have been killed for memory or forcibly stopped after a local timeout. Check what fleetjobs reports; the code alone does not mean the job is in the night queue.

4. Run `fj status` for the queue (for agents: this checkout's live jobs first; `--json` shows rows a long queue hides), `fj status --json` for job records or `fj cancel <id>` to stop a job. A queued job prints why it waits and how many jobs of its lane rank before it now, and prints that again every 5 minutes with the reason and the count at that moment, so read the last such line, not the first. The count is the current priority, not a start order.

   When the first line of `fj status` ends with `; slow: heavy has <n> queued, the oldest for <time>` (text output prints a warning that the lane is slow), a new job of that lane may wait as long as the oldest queued one: give your shell that much time, or use `fj submit` and `fj wait`.

With `--json` or `--format jsonl`, read the error from stderr when you omit the command or `fj` refuses it or cannot find it. Read `fj cancel --json` errors from stdout. Run `fj status` to check the job ID. See the [CLI reference](https://fleetjobs.wordswithagents.com/reference/cli#exit-codes) for exit codes.

Do not:

- Pipe input into `fj`. Stdin is not passed to the job. `fj` warns when stdin is redirected from a non-empty file, but does not check pipes. Pass the command a file path or run it without `fj`.
- Run the same command twice at once to speed it up. A second identical call from the same directory, with the same variables set for it, follows the first job. Files you changed after it started are not in its result. A call that sets another value in a variable is its own job.
- Wrap the command in `flock` to take turns with other agents. `fj` already queues it, and a job that waits for a lock holds a slot without working. A lock file outside the checkout also keeps the job on this machine.
- Take a lock that other work shares, such as one emulator, before you call `fj`: it stays held while the job queues. Take it inside the job without waiting, and queue again while it is busy:

  ```sh
  until fj flock -n -E 69 /run/lock/emulator.lock ./measure.sh; code=$?; [ $code -ne 69 ]; do sleep 30; done
  (exit $code)
  ```

  The second line returns the command's own exit code. `69` stands for a busy lock here: pick a code your command never returns. Each try queues again and nothing keeps the lock for it, so busier work can win it every time.

- Start a dev server or watcher through `fj` or `fj submit` expecting it to queue. It runs at once, outside the queue, under a time limit.
- Raise `FLEETJOBS_MAX` for a job that hangs, or before you have read the `done in … of … (n%)` line it prints: a job well under its limit needs another fix. The limit is 1200 seconds, 300 for `--light`, and `FLEETJOBS_MAX=0` removes it. Values above 2147483 seconds count as 2147483. A `--light` job with a limit over 1200 seconds, or none, waits in the heavy lane.

A second local job can wait despite free machine memory if the shared slice lacks room. See [Placement limits](https://fleetjobs.wordswithagents.com/guide/placement#limits).

A job on this machine runs with the whole environment of the `fj` call that started it, with `fj`, `fj --light` and `fj submit` alike. If a variable seems missing in a job, check it in the shell that called `fj`. The exception is a job queued for the night after a memory kill: it keeps only a few variables, such as `PATH`, `NODE_OPTIONS` and `CI`.

A job may run on another machine and its files come back when it ends. There it gets only the variables you set for it, over that machine's own environment; one whose name looks like a secret, such as `NPM_TOKEN` or `API_KEY`, keeps the job here. Set `FLEETJOBS_LOCAL=1` to keep a job here. On the other machine your checkout's copy lives in `~/overflow/mirror<checkout path>`, and that machine deletes copies unused for three days, or the least recently used when its disk runs low: leave them to it. If fleetjobs reports that it queued a job for the night after a memory kill, `fj night list` shows it, and `fj night reject <id>` cancels it. Give one ID per rejection. When your task forbids work that runs later, start the job with `FLEETJOBS_NIGHT_RUN=1`: a memory kill then exits `137` with no retry and no night run. `fj night run` takes no ID and runs all queued and accepted jobs.
