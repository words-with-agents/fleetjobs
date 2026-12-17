---
title: Environment variables
description: Every FLEETJOBS_* environment variable, its default value, exact parsing rule, and where fleetjobs reads it.
navigation.order: 3
icon: i-lucide-variable
---

fleetjobs reads the first table from the environment of each `fj` call, and the second from the SSH session environment on each host.

## Read from the `fj` call

| Variable | Default | Value rule and effect |
| --- | --- | --- |
| `FLEETJOBS_MAX` | `1200` (`300` with `--light`) | Seconds a job may run; over the limit, a local job gets `TERM` (exit `124`), then `KILL` 30 seconds later (exit `137`). Parsed with `Number()`: `0`, negative, or non-numeric disables the limit |
| `FLEETJOBS_LOCAL` | unset | Only `1` counts; keeps the job on this machine and overrides `FLEETJOBS_REMOTE=1` |
| `FLEETJOBS_REMOTE` | unset | Only `1` counts; lets any command (even without a lockfile) run on a host |
| `FLEETJOBS_DIR` | `~/.local/state/fleetjobs` | Path to the [store](/reference/job#the-store) |
| `FLEETJOBS_CONFIG` | `~/.config/fleetjobs/config.json` | Path to the [config file](/reference/config) |
| `FLEETJOBS_ABANDON` | `600` | Seconds without a waiter before a queued job exits `75` (`fj submit` gets six times as long, `3600` s). Applies while queued only; running jobs are never abandoned |
| `FLEETJOBS_SLICE` | `app-t3code-fleetjobs.slice` | Systemd slice for each local job's scope |
| `FLEETJOBS_NO_SCOPE` | unset | Any non-empty value runs local jobs without a systemd scope (`FLEETJOBS_NO_SCOPE=` has no effect) |
| `FLEETJOBS_OOM_WAIT` | `180` | Seconds to wait for memory before retrying a local job killed for memory |
| `FLEETJOBS_MAINTENANCE` | unset | Any value, including empty, lets `store prune` commands run through `fj` instead of exiting `64` |
| `FLEETJOBS_NIGHT_RUN` | unset | Set to `1` by `fj night run`; any value, even `0`, stops a memory-killed job from being queued again |
| `FLEETJOBS_FORMAT` | unset | Output format (`text`, `agent`, `json`, or `jsonl`) when `--format` or `--json` is not passed (for example `FLEETJOBS_FORMAT=json fj status` prints `fleetjobs/status@1`) |

## Read on a host

Set these in the host's non-interactive SSH environment (for example `/etc/environment`, or `~/.ssh/environment` with `PermitUserEnvironment yes` in `sshd_config`); they are never forwarded from the caller.

| Variable | Default | Effect |
| --- | --- | --- |
| `FLEETJOBS_HOST_MIN_MEM_GB` | `3` | Free memory below this marks the host busy |
| `FLEETJOBS_HOST_MIN_DISK_GB` | `15` | Free disk on the home filesystem below this marks the host busy |
| `FLEETJOBS_HOST_KEEP_FREE_GB` | `30` | Free disk below this deletes least-recently-used mirrors until free disk is above it again |
| `FLEETJOBS_HOST_MAX_OTHERS` | `25` | CPU percent of non-fleetjobs processes at or above which the host counts as busy while CPU pressure is 40% or more |
