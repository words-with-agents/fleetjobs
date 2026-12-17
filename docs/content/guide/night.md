---
title: Run the night queue
description: Schedule fj night run and review, accept, or reject jobs queued after repeated local out-of-memory kills.
navigation.order: 5
icon: i-lucide-moon
---

A local job killed for memory waits to retry once. If the retry is killed too, or memory does not free up in time, it enters the night queue. Then `fj` exits `137` and prints the night ID, command, and folder.

## Before you start

- Install `fj` with the [Quick start](/guide/installation).

## Schedule the night run

fleetjobs installs no timer; the queue runs only when something calls `fj night run`. The exit-137 notice still prints `it runs at 02:30 unless rejected` regardless of your schedule.

Schedule `fj night run` with cron (`crontab -e`) or a systemd user timer. Set `PATH=` above the entry using the folders `command -v fj` and `command -v node` print.

```text [crontab]
PATH=/home/me/.local/share/pnpm:/usr/local/bin:/usr/bin:/bin
30 2 * * * fj night run
```

Each run executes `queued` and `accepted` jobs in ID order (queue order) inside their working directories. Each runs as an `fj` call with `FLEETJOBS_NIGHT_RUN=1` so another kill is not queued again. Light jobs add `--light`, missing folders become `skipped`, and folders unchanged for 14 days are deleted. Check results with `fj night list`.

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

Reject a job before the run (`fj night accept <id>` sets it `accepted` again).

```sh
fj night reject 1217-143005-41822
```

```text [Output]
✔ no problems night reject

fleetjobs night: 1217-143005-41822 rejected: /home/me/app: pnpm build
```

After a run, inspect its state line and last 60 lines of `out`.

```sh
fj night show 1217-143005-41822
```

```text [Output]
✔ no problems night show

2026-12-17 14:30:05 /home/me/app: pnpm build [done 0]
dist/index.mjs  42 kB
built in 2s
```

`accept` or `reject` on a `running`, `done`, or `skipped` job exits `2` (`Night job <id> is <state> already.`). A damaged `entry.json` exits `2` (`Night job <id> has a damaged entry.json.`).

## States and kept environment

| State | Meaning |
| --- | --- |
| `queued` | Waiting for the next `fj night run` |
| `accepted` | Reviewed; runs on the next `fj night run` |
| `rejected` | Excluded from `fj night run` |
| `running` | Currently executing |
| `done` | Finished; output saved in `night/<id>/out` |
| `skipped` | Working directory no longer existed |

Night jobs run with only these variables:

| Source | Variables |
| --- | --- |
| Caller shell | `PATH`, `LANG`, `LC_*`, `NODE_OPTIONS`, `NODE_ENV`, `CI`, `VITEST_MAX_WORKERS`, `COREPACK_*`, `PNPM_HOME` |
| Caller fleetjobs settings | `FLEETJOBS_CONFIG`, `FLEETJOBS_DIR`, `FLEETJOBS_MAX`, `FLEETJOBS_LOCAL`, `FLEETJOBS_REMOTE`, `FLEETJOBS_SLICE`, `FLEETJOBS_NO_SCOPE`, `FLEETJOBS_OOM_WAIT`, `FLEETJOBS_ABANDON` |
| `fj night run` environment | `HOME`, `USER`, `XDG_RUNTIME_DIR` |

## Next

- [Placement](/guide/placement#when-memory-runs-out), local memory retries before a job enters the night queue.
- [Job record and store](/reference/job#the-store), `night/<id>/` layout and `entry.json` fields.
- [Commands](/reference/cli#fj-night), full usage and errors for `fj night`.
