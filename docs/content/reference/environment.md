---
title: Environment variables
description: Every environment variable fleetjobs reads, for time limits, placement, the store, systemd scopes, memory retries and the night run.
navigation.order: 3
icon: i-lucide-variable
---

Set these in the environment of the `fj` call, except where noted.

| Variable | Default | Effect |
| --- | --- | --- |
| `FLEETJOBS_MAX` | `1200`, `300` for `--light` | Seconds a job may run. After that it gets `TERM`, then `KILL` 30 seconds later, and exits 124. `0` means no limit |
| `FLEETJOBS_LOCAL` | unset | `1` keeps the job on this machine |
| `FLEETJOBS_REMOTE` | unset | `1` lets any command leave, not only builds, tests, typechecks and lint |
| `FLEETJOBS_DIR` | `~/.local/state/fleetjobs` | The store. See [the job record](/reference/job#the-store) |
| `FLEETJOBS_ABANDON` | `600` | Seconds without a waiter before a job leaves the queue with exit 75. A job from `fj submit` gets six times as long |
| `FLEETJOBS_SLICE` | `app-t3code-fleetjobs.slice` | The systemd slice for each job's scope |
| `FLEETJOBS_NO_SCOPE` | unset | Any value runs jobs without a systemd scope |
| `FLEETJOBS_OOM_WAIT` | `180` | Seconds to wait for memory before the retry after a kill |
| `FLEETJOBS_MAINTENANCE` | unset | Any value lets `pnpm store prune` run through `fj`; without it `fleetjobs` refuses with exit 64 |
| `FLEETJOBS_CONFIG` | `~/.config/fleetjobs/config.json` | The config file to read. The live tests use it |
| `FLEETJOBS_NIGHT_RUN` | unset | Set by `fj night run`. A job killed for memory is not queued again |

## On a host

These are read by the host script, in the environment of the ssh session on the host. They change when a host counts as busy and when it deletes mirrors.

| Variable | Default | Effect |
| --- | --- | --- |
| `FLEETJOBS_HOST_MIN_MEM_GB` | `3` | Free memory below this makes the host busy |
| `FLEETJOBS_HOST_MIN_DISK_GB` | `15` | Free disk below this makes the host busy |
| `FLEETJOBS_HOST_KEEP_FREE_GB` | `30` | Free disk below this makes the host delete its least recently used mirrors until it is above it again |
| `FLEETJOBS_HOST_MAX_OTHERS` | `25` | The percent of the CPUs that other processes may use while CPU pressure is 40% or more |

`HEAVY_WAIT` and `HEAVY_REMOTES` of the old bash heavy script have no new name, and the other `HEAVY_` variables are now `FLEETJOBS_`. See [Migrating](/guide/migrating).
