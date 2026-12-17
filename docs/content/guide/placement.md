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

Jobs enter `heavy` by default, or `light` with `--light`. Five slots exist here: `heavy-1`, `heavy-2`, and `light-1` are always open. `heavy-3` and `light-2` open from 10-second `/proc/pressure` averages (`avg10`) and free memory (see [Limits](#limits)). Without `/proc/pressure`, pressure counts as 100%, keeping those two closed. A heavy `short` job (last runs <= 30 s) may borrow `light-1` when free and no light job waits.

Local jobs run in `FLEETJOBS_SLICE`, inside the slice your agent sessions share. While another job runs here, a new job waits with `memory stalls here while another job runs` (or moves to a host) if the shared slice nears its cap or stalls while memory is short. Stalls with free memory do not block starts, and a job starts despite a stall when local slots are empty.

## Order and finishes first

Light jobs place before heavy ones. Within a lane, the lowest score goes first; older jobs win ties. A score is the checkout's decayed local heavy usage, plus seconds its heavy jobs hold here now, minus seconds waited. A checkout is the nearest parent folder with `.git`; usage counts local heavy runs only. Short jobs start 10 minutes ahead, and `confirm` reruns (host failures rechecked here; see [Trust](/guide/trust)) go first.

In score order, each job takes the worker where it finishes first:

- **Local slot**: when the slot frees plus the estimate, the median of the last five runs of the same command and folder (`key`), or 60 s with no history. Runs sharing only the first three words can mark a command `long` (900 s or more; see [Job record and store](/reference/job)) without giving an estimate.
- **Host slot**: when a slot frees, plus copy time, plus the estimate divided by host `speed` ([Config file](/reference/config)), skipping down or busy hosts.

When the fastest worker is busy, the job waits and reserves it so later jobs may start elsewhere.

## Which jobs may leave

Only heavy builds, tests, typechecks, and lint in a git checkout with a lockfile and no secrets leave by default. Jobs failing a rule stay here and print `it stays on this machine because <why>` while waiting (omitted for light jobs, `FLEETJOBS_LOCAL=1`, or no hosts). See [Runs on a host](/reference/host-runs) for every rule and word list.

For a host run, fleetjobs probes over SSH, syncs with `rsync`, runs under `bwrap`, and copies back checksum-verified files ([Runs on a host](/reference/host-runs#copy-install-and-execution)).

## Dev servers and watchers

Matching commands run outside the queue without a slot under `fj` and `fj submit`. Names like `pnpm devtools` and `sh -c "pnpm dev"` do not match.

| Match rule | Values |
| --- | --- |
| Whole argument (basename after `/`) | `dev`, `serve`, `preview`, `start`, `watch`, `--watch`, `dev:*`, `serve:*`, `preview:*` |
| Skipped flag values | Arguments after `-t`, `--testNamePattern`, `-g`, `--grep`, `-m`, `--message` |

They keep the normal time limit and print:

```text [stderr]
fleetjobs: dev servers and watchers run outside the queue (limit 1200s, FLEETJOBS_MAX=0 for none).
```

## When memory runs out

Each local job runs in a systemd scope under `FLEETJOBS_SLICE`, bound to the caller's unit with `BindsTo=`. With `choom` on `PATH`, it runs under `choom -n 1000` so the kernel kills it before your session.

A memory kill exits `137`. The supervisor waits up to `FLEETJOBS_OOM_WAIT` seconds (default `180`) for low stalls, slice headroom for the job's peak, and the retry target below, then retries once. If the retry is killed too, or memory does not free up in time, it enters the [night queue](/guide/night). Dev servers and watchers are neither retried nor queued.

## Limits

| Rule | Value |
| --- | --- |
| Always-open slots | `heavy-1`, `heavy-2`, `light-1` |
| `heavy-3` (idle) opens | CPU `avg10` < 10%, full I/O `avg10` < 25%, >= 8 GB free |
| `light-2` opens | CPU `avg10` < 20%, >= 4 GB free |
| Minimum free memory to start | 4 GB (`heavy`), 2 GB (`light`) |
| Shared-slice second-job gate | Hold within 512 MB of `memory.max`, or >= 10% full memory stall while memory is short |
| Memory is short | < 4 GB free, or the jobs' slice or any slice above it within 1 GB of `memory.high` or `memory.max` |
| Default time limit (`FLEETJOBS_MAX`) | `1200` s (`heavy`), `300` s (`light`) |
| Fair-share half-life and window | 30 min half-life; runs older than 4 hours ignored |
| `short` class threshold and bonus | Last runs <= 30 s; 10 min head start |
| Assumed estimate (no history) | 60 s |
| Memory retry target | `peak + 2 GB`, clamped to 4–12 GB (`heavy`) or 2–12 GB (`light`) |

## Related

- [Runs on a host](/reference/host-runs), leave rules, exclusions, and host busy limits.
- [Config file](/reference/config), lowering local slot counts and adding hosts.
- [Trust](/guide/trust), when host results rerun locally.
