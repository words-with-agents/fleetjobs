---
title: Run the night queue
description: Schedule fj night run and review, accept, or reject jobs queued after repeated local out-of-memory kills.
navigation.order: 5
icon: i-lucide-moon
---

A local job killed for memory twice enters the night queue. A job whose retry wait runs out of time enters it too. In both cases, `fj` exits `137` and prints the night ID, command, and folder.

## Before you start

- Install `fj` with the [Quick start](/guide/installation).

## Schedule the night run

No timer is installed with fleetjobs. The night queue runs only when something calls `fj night run`. The exit-137 notice still prints `it runs at 02:30 unless rejected` regardless of your schedule.

Schedule `fj night run` with cron (`crontab -e`) or a systemd user timer. For example, run daily at 02:30:

```sh
30 2 * * * fj night run
```

Each run executes `queued` and `accepted` jobs in ID order (the order queued) inside each job's working directory. Every night job runs as its own `fj` call with `FLEETJOBS_NIGHT_RUN=1` so another memory kill is not queued again. Light jobs start with `--light`, missing directories become `skipped`, and folders unchanged for 14 days are deleted.

```sh
fj night run
```

```text [Output]
fleetjobs night: ran 1 job(s).
```

## Review, accept, or reject jobs

Night IDs use the form `MMDD-HHMMSS-<pid>`. A queued job runs unless rejected; `accept` records review and runs it either way.

```sh
fj night list
```

```text [Output]
1217-143005-41822  queued     2026-12-17 14:30:05 /home/me/app: pnpm build
```

Accept, reject, or inspect the state line and last 60 lines of `out`:

```sh
fj night accept 1217-143005-41822
fj night reject 1217-143005-41822
fj night show 1217-143005-41822
```

```text [Output]
fleetjobs night: 1217-143005-41822 accepted: /home/me/app: pnpm build
fleetjobs night: 1217-143005-41822 rejected: /home/me/app: pnpm build
2026-12-17 14:30:05 /home/me/app: pnpm build [done 0]
```

Calling `accept` or `reject` on a running or finished job exits `2` (`Night job <id> is <state> already.`). A damaged `entry.json` exits `2` (`Night job <id> has a damaged entry.json.`).

## States and kept environment

| State | Meaning |
| --- | --- |
| `queued` | Waiting for the next `fj night run` |
| `accepted` | Reviewed; runs on the next `fj night run` |
| `rejected` | Excluded from `fj night run` |
| `running` | Currently executing |
| `done` | Finished; output saved in `night/<id>/out` |
| `skipped` | Working directory no longer existed |

Night jobs keep only selected caller variables plus `HOME`, `USER`, and `XDG_RUNTIME_DIR` from `fj night run`:

| Source | Variables |
| --- | --- |
| Caller shell | `PATH`, `LANG`, `LC_*`, `NODE_OPTIONS`, `NODE_ENV`, `CI`, `VITEST_MAX_WORKERS`, `COREPACK_*`, `PNPM_HOME` |
| Caller fleetjobs settings | `FLEETJOBS_CONFIG`, `FLEETJOBS_DIR`, `FLEETJOBS_MAX`, `FLEETJOBS_LOCAL`, `FLEETJOBS_REMOTE`, `FLEETJOBS_SLICE`, `FLEETJOBS_NO_SCOPE`, `FLEETJOBS_OOM_WAIT`, `FLEETJOBS_ABANDON` |
| `fj night run` environment | `HOME`, `USER`, `XDG_RUNTIME_DIR` |

## Next

- [Placement](/guide/placement#when-memory-runs-out), local memory retries before a job enters the night queue.
- [Job record and store](/reference/job#the-store), `night/<id>/` layout and `entry.json` fields.
- [Commands](/reference/cli#fj-night), full usage and errors for `fj night`.
