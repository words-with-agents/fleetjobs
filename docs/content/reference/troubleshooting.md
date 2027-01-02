---
title: Troubleshooting
description: Look up seven fleetjobs and fj stderr messages to find why each happens and how to fix it.
navigation.order: 7
icon: i-lucide-wrench
---

Look up a `fleetjobs:` or `fj:` stderr message below to find its cause and fix.

## `fleetjobs: job <id> is waiting because <reason>`

Printed when a job queues, and again every 5 minutes as `still waits after <time> because <reason>` with the reason at that moment. `behind <n> other <lane> jobs` counts the jobs of the lane that the scheduler ranks before it at that moment. It is no start order: a later job can start first when a place opens that the earlier ones cannot use, and the count rises when a job with more priority arrives. The first line adds how long to expect in the queue when that is a minute or more: the jobs ahead, times the mean run of the lane's jobs that started in the last hour, divided by the lane's jobs running now (at least one for the estimate). Both counts exclude dev servers and watchers. Reattach with `fj wait <id>` or inspect with `fj status`.

| Reason | Cause and fix |
| --- | --- |
| `the local slots are full` | Config `local` caps the lane below defaults; wait or raise `local` in [Config file](/reference/config) |
| `memory is short here while another job runs` | Shared slice has less room than the lane needs, or is stalling; wait for the other job |
| `less than 4 GB of memory is free` | Free memory is below the lane floor (2 GB for `light`); wait |
| `<slot>` or `<host> frees first` | Scheduler reserved the fastest busy slot or host; wait for it. For a local slot the line names the job that holds it and how long it has run; `fj status` shows its command |
| `another job of this checkout runs on <host>` | One host runs one job per checkout; wait for it |
| `<host> is busy (<why>)` | Host failed its probe; see the busy entry below |

## `it stays on this machine because <why>`

A job failed a leave rule such as `.env` files, secret variables, or a non-build command.

Match `<why>` in [Runs on a host](/reference/host-runs#rules-for-leaving), or set `FLEETJOBS_REMOTE=1` for non-build commands and lockfile-free checkouts.

## `<host> is busy (overflow is off (no ~/overflow/ENABLED))`

The host lacks `~/overflow/ENABLED` or failed a probe (free memory, disk, CPU, or `down: <ssh error>`).

Create it, or check resources and SSH ([Runs on a host](/reference/host-runs#probes-and-busy-thresholds)). A host that was down is probed again after 2 minutes; delete `hosts/<name>.json` in the store to probe now.

```sh
ssh me@build-box 'mkdir -p ~/overflow && touch ~/overflow/ENABLED'
```

## `fj: <cmd>: command not found`

The executable is missing from `PATH`, checked upfront for local-only jobs or at run time otherwise; `version`, `auth`, `help`, `repo`, `pr`, `issue`, and `login` add `fj here is fleetjobs, not the Forgejo CLI.`.

Install the tool, fix `PATH`, or invoke Forgejo's own binary.

## `fleetjobs: exit 137: … ran short of memory`

Local memory ran out; the line names the killer: `systemd-oomd or the kernel` or the memory guard of a wrapper host (an app that starts your agents).

Wait for the automatic retry ([Placement](/guide/placement#when-memory-runs-out)), or list the [night queue](/guide/night).

```sh
fj night list
```

## `dependencies for this lockfile failed to install on <host> before`

A prior install for this lockfile hash failed on `<host>` (exit `203`, printing 15 log lines), so later jobs fall back locally.

Read `<mirror>/.fleetjobs-install.log`, fix the host (such as missing `bwrap`), and remove `.fleetjobs-install-failed`.

```sh
ssh me@build-box 'tail -n 30 ~/overflow/mirror/home/me/app/.fleetjobs-install.log'
ssh me@build-box 'rm ~/overflow/mirror/home/me/app/.fleetjobs-install-failed'
```

## `fleetjobs: copying the checkout to <host> failed: <error>`

Syncing the checkout to `<host>` with `rsync` failed (exit `208`), so the job runs locally instead.

Check SSH, `rsync`, and free disk on the host.

```sh
ssh me@build-box 'command -v rsync && df -h ~'
```
