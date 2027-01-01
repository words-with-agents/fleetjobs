---
title: Environment variables
description: Every FLEETJOBS_* environment variable, its default value, exact parsing rule, and where fleetjobs reads it.
navigation.order: 3
icon: i-lucide-variable
---

fleetjobs reads the first table from the `fj` call and the second from each host's SSH environment.

## Read from the `fj` call

| Variable | Default | Value rule and effect |
| --- | --- | --- |
| `FLEETJOBS_MAX` | `1200` (`300` `--light`) | Seconds to run (`Number()`; `0`, negative, or non-numeric disables limit; at most `2147483`, about 24 days). Over limit locally: `TERM` (`124`), then `KILL` 30 s later (`137`). Over `1200` or without a limit, a `--light` job waits in `heavy` |
| `FLEETJOBS_LOCAL` | unset | `1` only; keeps job local, beats `FLEETJOBS_REMOTE=1` |
| `FLEETJOBS_REMOTE` | unset | `1` only; lets any command (even without lockfile) use a host |
| `FLEETJOBS_DIR` | `~/.local/state/fleetjobs` | [Store](/reference/job#the-store) path |
| `FLEETJOBS_CONFIG` | `~/.config/fleetjobs/config.json` | [Config file](/reference/config) path |
| `FLEETJOBS_ABANDON` | `600` | Seconds a queued `fj <cmd>` stays without a waiter before exit `75`; no effect on `fj submit` or running jobs |
| `FLEETJOBS_SLICE` | `fleetjobs.slice`, or the slice the wrapper host names | Systemd slice for local job scopes |
| `FLEETJOBS_NO_SCOPE` | unset | Non-empty value runs local jobs without a systemd scope |
| `FLEETJOBS_OOM_WAIT` | `180` | Seconds to wait for memory before retrying an OOM kill |
| `FLEETJOBS_WAIT_REPEAT` | `300` | Seconds between the lines a queued job prints about why it waits |
| `FLEETJOBS_MAINTENANCE` | unset | Any value (even empty) allows `store prune` instead of exit `64` |
| `FLEETJOBS_NIGHT_RUN` | unset | Any value (even `0`) ends a job killed for memory with no retry and no night queue; `fj night run` sets `1` |
| `FLEETJOBS_FORMAT` | unset | `text`, `agent`, `json`, or `jsonl` when no flag is passed |

## Read on a host

Set in the host's non-interactive SSH environment (such as `/etc/environment`); never forwarded from the caller.

| Variable | Default | Effect |
| --- | --- | --- |
| `FLEETJOBS_HOST_MIN_MEM_GB` | `3` | Busy below this many GB free memory |
| `FLEETJOBS_HOST_MIN_DISK_GB` | `15` | Busy below this many GB free on home filesystem |
| `FLEETJOBS_HOST_KEEP_FREE_GB` | `30` | Delete oldest mirrors until this many GB are free |
| `FLEETJOBS_HOST_MAX_OTHERS` | `25` | Busy at or above this non-fleetjobs CPU % while CPU pressure >= 40% |

## Kept by night jobs

[Night jobs](/guide/night) keep caller `PATH`, `LANG`, `LC_*`, `NODE_OPTIONS`, `NODE_ENV`, `CI`, `VITEST_MAX_WORKERS`, `COREPACK_*`, and `PNPM_HOME`. They also keep caller `FLEETJOBS_CONFIG`, `FLEETJOBS_DIR`, `FLEETJOBS_MAX`, `FLEETJOBS_LOCAL`, `FLEETJOBS_REMOTE`, `FLEETJOBS_SLICE`, `FLEETJOBS_NO_SCOPE`, `FLEETJOBS_OOM_WAIT`, and `FLEETJOBS_ABANDON`, plus the variable that names the caller's [wrapper host](/guide/placement#when-memory-runs-out), so its slice and memory rules apply at night too. They take `HOME`, `USER`, and `XDG_RUNTIME_DIR` from `fj night run`.
