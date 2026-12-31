---
title: Run the night queue
description: Schedule fj night run and review, accept, or reject jobs queued after repeated local out-of-memory kills.
navigation.order: 5
icon: i-lucide-moon
---

A local job killed for memory retries once if memory frees up in time. If it does not, or the retry is killed too, it enters the night queue, exits `137`, and prints its ID, command, and folder. To keep a job out of the queue, start it with `FLEETJOBS_NIGHT_RUN=1`: a memory kill then exits `137` with no retry.

## Before you start

- Install `fj` with the [Quick start](/guide/installation).

## Schedule the night run

No timer is installed; the queue runs only when something calls `fj night run`. The exit-137 notice still prints `it runs at 02:30 unless rejected` regardless of your schedule.

Schedule `fj night run` with cron (`crontab -e`) or a systemd user timer, setting `PATH` to include `fj` and `node`.

```text [crontab]
PATH=/home/me/.local/share/pnpm:/usr/local/bin:/usr/bin:/bin
30 2 * * * fj night run
```

Each run executes `queued` and `accepted` jobs in ID (queue) order in their working directories, calling `fj` with `FLEETJOBS_NIGHT_RUN=1` so another kill is not re-queued. A light job runs with `--light`. A job whose folder is gone becomes `skipped`. A job whose night run was killed is `queued` again. The run also deletes entries of the night queue that have not changed for 14 days.

```sh
fj night run
```

```text [Output]
✔ 1 info night run

info   fleetjobs night: ran 1 job(s).
```

## Review, accept, or reject jobs

IDs use `MMDD-HHMMSS-<pid>`. Queued jobs run unless rejected; `accept` records review and runs either way.

```sh
fj night list
```

```text [Output]
✔ no problems night list

1217-143005-41822  queued     2026-12-17 14:30:05 /home/me/app: pnpm build
```

An entry that cannot be read shows as `damaged` and does not run.

Reject a job before the run:

```sh
fj night reject 1217-143005-41822
```

```text [Output]
✔ no problems night reject

fleetjobs night: 1217-143005-41822 rejected: /home/me/app: pnpm build
```

Undo the rejection with `fj night accept <id>`:

```sh
fj night accept 1217-143005-41822
```

```text [Output]
✔ no problems night accept

fleetjobs night: 1217-143005-41822 accepted: /home/me/app: pnpm build
```

After a run, inspect its state line and last 60 lines of `out`.

```sh
fj night show 1217-143005-41822
```

```text [Output]
✔ no problems night show

2026-12-17 14:30:05 /home/me/app: pnpm build [done 0]
built in 2s
$ echo built in 2s
```

Running `accept` or `reject` on a `running`, `done`, or `skipped` job exits `2` (`Night job <id> is <state> already.`).

## States and kept environment

| State | Meaning |
| --- | --- |
| `queued` | Waiting for the next `fj night run` |
| `accepted` | Reviewed; runs on the next `fj night run` |
| `rejected` | Excluded from `fj night run` |
| `running` | Currently executing |
| `done` | Finished; output saved in `night/<id>/out` |
| `skipped` | Working directory no longer existed |

Night jobs keep only the `PATH`, locale, Node, and pnpm variables, the wrapper host's thread, and the `FLEETJOBS_*` settings of the call that queued the job ([Environment variables](/reference/environment#kept-by-night-jobs)).

## Next

- [Placement](/guide/placement#when-memory-runs-out), local memory retries before a job enters the night queue.
- [Job record and store](/reference/job#the-store), `night/<id>/` retention in the store.
- [Commands](/reference/cli#fj-night), full usage and errors for `fj night`.
