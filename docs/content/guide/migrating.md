---
title: Migrating from the old bash heavy script
description: What changes for agents, scripts and config when fleetjobs replaces the old bash heavy script, and how to compare the two on your own logs.
navigation.order: 7
icon: i-lucide-arrow-right-left
---

fleetjobs replaces the old bash `heavy` script with a command called `fleetjobs`, or `fj` for short. `fj <cmd>` and `fj --light <cmd>` behave like `heavy <cmd>` and `heavy --light <cmd>`, and so do `status` and `night`. What changes is the names, and that jobs queue and no longer give up.

## Changes

| Old bash heavy | fleetjobs |
| --- | --- |
| `heavy <cmd>` | `fj <cmd>`, or `fleetjobs <cmd>`. There is no `heavy` command |
| `HEAVY_MAX`, `HEAVY_LOCAL`, `HEAVY_REMOTE`, `HEAVY_DIR`, `HEAVY_SLICE`, `HEAVY_NO_SCOPE`, `HEAVY_OOM_WAIT`, `HEAVY_NIGHT_RUN` | The same names with `FLEETJOBS_` in place of `HEAVY_`. The old names do nothing |
| Waits `HEAVY_WAIT` seconds for a slot, then exits 75 | Queues the job with no limit |
| One process per call, killed with its shell | A detached job. `fj wait <id>` picks it up again |
| No way to queue and return | `fj submit <cmd>` prints a job id |
| Hosts in `~/.config/heavy/remotes`, or in `HEAVY_REMOTES` | `hosts` in `~/.config/fleetjobs/config.json` |
| Slot counts fixed in the script | `local` in the config file |
| Logs in `~/.cache/heavy.log` | One JSON record for each job in `log/jobs.jsonl` in the store |
| Every remote failure runs here again | Only suspect ones, by the [trust table](/guide/trust) |
| `HEAVY_DIR` defaulted to `~/.cache` | `FLEETJOBS_DIR` defaults to `~/.local/state/fleetjobs` |
| Jobs in `heavy-*.scope` under `app-t3code-heavy.slice` | Jobs in `fleetjobs-*.scope` under `app-t3code-fleetjobs.slice` |

A full queue no longer gives exit 75. A job exits 75 only when nobody has waited for it for 10 minutes, or 60 if it came from `fj submit`. `FLEETJOBS_ABANDON` changes the 10 minutes.

The retry after an out-of-memory kill stays. A tool that watches job scopes or sets limits on the slice must use the new names.

## Compare before you switch

`fj replay` reads the old logs and runs the scheduler over them, so you can see what the queue would have done:

```sh
fj replay --policy bash
fj replay --policy default --host build-box:2
```

The first run checks that the replay reproduces your logged waits. The second shows waits under the new scheduler with a host of two slots. See [replay](/reference/cli#fj-replay).

## Switch

1. Install fleetjobs.
2. Change every call of `heavy` to `fj` in scripts, timers and agent instructions, and every `HEAVY_` variable to `FLEETJOBS_`.
3. Move the lines of `~/.config/heavy/remotes` into `hosts`. See [Remote hosts](/guide/hosts).
4. Point anything that watches job scopes or limits their slice at `fleetjobs-*.scope` and `app-t3code-fleetjobs.slice`.
5. Let the old jobs drain, then remove the old script. Both share the host slots in `~/overflow` while they drain.
6. Point agents at [the For agents page](/guide/agents).
