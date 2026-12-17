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

Jobs enter `heavy` by default, or `light` with `--light`. Slots `heavy-1`, `heavy-2`, and `light-1` are always open; `heavy-3` and `light-2` open from 10-second `/proc/pressure` averages (`avg10`) and free memory ([Limits](#limits)). Without `/proc/pressure`, pressure counts as 100%, keeping both closed. A heavy `short` job may borrow `light-1` when free and no light job waits.

Local jobs run in `FLEETJOBS_SLICE`, under the parent slice shared with agent sessions. While another job runs here, a new job waits (`memory stalls here while another job runs`) or uses a host when that slice nears its cap or stalls with short memory. Stalls with free memory do not block starts, and empty local slots start despite stalls.

## Order and finishes first

Light jobs place before heavy ones. Within a lane, lowest score goes first; older jobs win ties. Score is the checkout's decayed local heavy usage, plus seconds its heavy jobs hold here now, minus seconds waited. A checkout is the nearest parent folder with `.git`. Short jobs start 10 minutes ahead, and `confirm` reruns ([Trust](/guide/trust)) go first.

In score order, each job takes the worker where it finishes first.

- **Local slot**: when the slot frees plus estimate (median of last five runs of the same `key`, or 60 s; matching only the first three words can mark a job `long` without giving an estimate).
- **Host slot**: when a slot frees, plus copy time, plus estimate divided by `speed` ([Config file](/reference/config)), skipping down or busy hosts.

When the fastest worker is busy, the job waits and reserves it so later jobs may start elsewhere.

## Which jobs may leave

A job failing a rule in [Runs on a host](/reference/host-runs) stays here, printing `it stays on this machine because <why>` while waiting (omitted for light jobs, `FLEETJOBS_LOCAL=1`, or no hosts).

For a host run, fleetjobs probes over SSH, syncs with `rsync`, runs under `bwrap`, and copies back checksum-verified files ([Runs on a host](/reference/host-runs#copy-install-and-execution)).

## Dev servers and watchers

Matching commands run outside the queue without a slot under `fj` and `fj submit`, keeping the normal time limit (`pnpm devtools` and `sh -c "pnpm dev"` do not match).

| Match rule | Values |
| --- | --- |
| Whole argument (basename after `/`) | `dev`, `serve`, `preview`, `start`, `watch`, `--watch`, `dev:*`, `serve:*`, `preview:*` |
| Skipped flag values | Arguments after `-t`, `--testNamePattern`, `-g`, `--grep`, `-m`, `--message` |

```text [stderr]
fleetjobs: dev servers and watchers run outside the queue (limit 1200s, FLEETJOBS_MAX=0 for none).
```

## When memory runs out

Each local job runs in a systemd scope under `FLEETJOBS_SLICE`, bound to the caller's unit with `BindsTo=`. With `choom` on `PATH`, `choom -n 1000` lets the kernel kill it before your session.

A memory kill exits `137`. The supervisor waits up to `FLEETJOBS_OOM_WAIT` seconds (default `180`) for low stalls, slice headroom for peak memory, and the retry target below, then retries once. A second kill, or timing out, sends it to the [night queue](/guide/night). Dev servers and watchers neither retry nor queue.

## Limits

| Rule | Value |
| --- | --- |
| Always-open slots | `heavy-1`, `heavy-2`, `light-1` |
| `heavy-3` (idle) | CPU `avg10` < 10%, full I/O `avg10` < 25%, >= 8 GB free |
| `light-2` | CPU `avg10` < 20%, >= 4 GB free |
| Start floor | 4 GB free (`heavy`), 2 GB (`light`) |
| Second-job gate | Hold within 512 MB of `memory.max`, or >= 10% full memory stall while memory is short |
| Memory is short | < 4 GB free, or jobs' slice or any ancestor within 1 GB of `memory.high` or `memory.max` |
| Default limit (`FLEETJOBS_MAX`) | `1200` s (`heavy`), `300` s (`light`) |
| Fair-share decay | 30 min half-life; runs over 4 hours ignored |
| `short` class | Last runs <= 30 s; 10 min head start |
| Assumed estimate | 60 s (no history) |
| Memory retry target | `peak + 2 GB`, clamped to 4–12 GB (`heavy`) or 2–12 GB (`light`) |

## Related

- [Runs on a host](/reference/host-runs), leave rules, exclusions, and busy limits.
- [Config file](/reference/config), local slot caps and hosts.
- [Trust](/guide/trust), when host results rerun locally.
