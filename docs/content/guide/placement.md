---
title: Placement
description: How fleetjobs schedules queued jobs across local slots and hosts, handles dev servers, and retries out-of-memory kills.
navigation.order: 6
icon: i-lucide-git-fork
---

Every job has a store record and a detached supervisor. On each tick the supervisor asks the scheduler whether to start or wait, then runs the job.

```mermaid
flowchart TD
  A["fj command"] --> B{"Dev server or watcher?"}
  B -->|Yes| C["Run outside queue"]
  B -->|No| D{"May leave this machine?"}
  D -->|No| E["Local slot"]
  D -->|Yes| F{"Finishes first on a host?"}
  F -->|No| E
  F -->|Yes| G["Run on host"]
  G --> H["Keep result or rerun locally"]
```

## Lanes and slots

Jobs enter `heavy` by default, or `light` with `--light`. Slots `heavy-1`, `heavy-2`, and `light-1` are always open; `heavy-3` and `light-2` open from 10-second `/proc/pressure` averages (`avg10`) and free memory ([Limits](#limits)). Without `/proc/pressure`, pressure counts as 100%, keeping both closed. A heavy job whose last runs took 30 seconds or less (class `short`) may borrow `light-1` when free, no light job waits, and the job has a limit of at most 1200 seconds. When heavy slots are scarce, a short job prefers the free light slot so a longer job can start too.

Local jobs run in systemd scopes in one slice (`FLEETJOBS_SLICE`), under the slice shared with agent sessions. While another job runs here, a new job waits (`memory is short here while another job runs`) or uses a host when that slice has less room than the lane needs or stalls with short memory. A stall while memory is free does not hold a job back, and the first job starts despite stalls.

## Order and finishes first

Light jobs place before heavy ones. Within a lane, lowest score goes first; older jobs win ties. Score is the checkout's decayed local heavy usage, plus seconds its heavy jobs hold here now, minus seconds waited. A checkout is the nearest parent folder with `.git`. Short jobs start 10 minutes ahead. `confirm` reruns (suspect host failures rerun here; [Trust](/guide/trust)) start 30 minutes ahead, whatever their checkout used.

A light job tries a local slot first. If it has to wait, it can use one slot on an idle host when that saves time and no queued heavy job can use a host.

In score order, each job takes the worker where it finishes first.

- **Local slot**: when the slot frees plus estimate (median of the last five runs of the same command in the same folder, else in the same folder of another worktree of the repository, or 60 s without history).
- **Host slot**: when a slot frees, plus copy time, plus estimate divided by `speed` ([Config file](/reference/config)), skipping down or busy hosts. A host runs one job per checkout at a time.

When the fastest worker is busy, the job waits and reserves it so later jobs may start elsewhere.

## Which jobs may leave

A job failing a rule in [Runs on a host](/reference/host-runs) stays here, printing `it stays on this machine because <why>` while waiting (omitted for `FLEETJOBS_LOCAL=1` or no hosts).

For a host run, fleetjobs probes over SSH, syncs with `rsync`, runs under `bwrap`, and copies back checksum-verified files ([Runs on a host](/reference/host-runs#copy-install-and-execution)).

## Dev servers and watchers

A command with an argument from the table below runs outside the queue and takes no slot under `fj` and `fj submit`. It keeps the normal time limit.

| Match rule | Values |
| --- | --- |
| Text after the last `/`, or the whole argument if there is no `/` | `dev`, `serve`, `preview`, `watch`, `--watch`, `dev:*`, `serve:*`, `preview:*` |
| Whole argument, not a path or the file a shell runs | `start` |
| Skipped flag values | Arguments after `-t`, `--testNamePattern`, `-g`, `--grep`, `-m`, `--message` |
| Does not match | `pnpm devtools`, `sh -c "pnpm dev"`, `bash start`, `bash -e start`, `bash scripts/start` |

```text [stderr]
fleetjobs: dev servers and watchers run outside the queue (limit 1200s, FLEETJOBS_MAX=0 for none).
```

## When memory runs out

Scopes bind to the caller (`BindsTo=`) only when it runs in a scope or service of the user's systemd manager. Under a wrapper host (an app that starts your agents) with `choom` on `PATH`, `choom` gives the job a higher OOM score than the agents, so the kernel kills it before your session. Without a wrapper host, fleetjobs leaves OOM scores alone.

A memory kill exits `137`. The supervisor waits up to `FLEETJOBS_OOM_WAIT` seconds (default `180`) for low stalls, peak-memory headroom, and the retry target below, then retries once. While systemd-oomd is set to kill in the slice above fleetjobs' and that slice's memory stall is at its limit, the retry waits too, because it would be killed again. The limit is the slice's `ManagedOOMMemoryPressureLimit=`, or the default that `oomctl` reports when the slice sets none; if neither is known, the retry does not wait for it. A retry that ends without a memory kill prints `fleetjobs: the retry passed.` or `fleetjobs: the retry exited <code>, …`. If the retry is killed too, or memory does not free up in time, the job goes to the [night queue](/guide/night). Dev servers and watchers neither retry nor queue.

## Limits

| Rule | Value |
| --- | --- |
| `heavy-3` (idle) | CPU `avg10` < 10%, full I/O `avg10` < 25%, >= 8 GB free |
| `light-2` | CPU `avg10` < 20%, >= 4 GB free |
| Start floor | 4 GB free (`heavy`), 2 GB (`light`) |
| Second-job gate | Hold when the lane's start floor does not fit below `memory.high` or `memory.max` in the jobs' slice or any ancestor (idle file cache counts as room, and 512 MB stay free below the shared slice's `memory.max`), or >= 10% full memory stall while memory is short |
| Memory is short | < 4 GB free, or < 1 GB below `memory.high` or `memory.max` in the jobs' slice or any ancestor, excluding idle file cache |
| Default limit (`FLEETJOBS_MAX`) | `1200` s (`heavy`), `300` s (`light`) |
| Longest `light` limit | `1200` s; a `--light` job with a higher limit, or none, waits in `heavy` |
| Fair-share decay | 30 min half-life; runs that ended over 4 hours ago do not count |
| Assumed estimate | 60 s (no history) |
| Memory retry target | `peak + 2 GB`, clamped to 4–12 GB (`heavy`) or 2–12 GB (`light`) |

## Related

- [Runs on a host](/reference/host-runs), leave rules, exclusions, and busy limits.
- [Config file](/reference/config), local slot caps and hosts.
- [Trust](/guide/trust), when host results rerun locally.
