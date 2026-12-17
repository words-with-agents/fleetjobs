---
title: Troubleshooting
description: Causes and fixes for seven fleetjobs and fj stderr messages.
navigation.order: 7
icon: i-lucide-wrench
---

Look up a `fleetjobs:` or `fj:` stderr message below to find its cause and fix.

## `fleetjobs: job <id> is waiting because <reason>`

Printed once per wait with the first reason. If your shell gives up, reattach with `fj wait <id>` or inspect with `fj status`.

| Reason | Cause and fix |
| --- | --- |
| `the local slots are full` | Config `local` limits are capping the lane below its defaults; wait, or raise `local` back toward the defaults in [Config file](/reference/config) (values above defaults open nothing) |
| `memory stalls here while another job runs` | Shared systemd slice is near its memory limit or stalling; wait for the other job |
| `less than 4 GB of memory is free` | Free memory is below the lane floor (2 GB for `light`); free memory or wait |
| `<slot> or <host> frees first` (for example `heavy-1 frees first`) | The scheduler reserved the fastest busy slot or host; wait for it to open |
| `another job of this checkout runs on <host>` | One host runs one job per checkout at a time; wait for the earlier job |
| `<host> is busy (<why>)` | The host failed its probe; see the busy entry below |

## `it stays on this machine because <why>`

A heavy job failed a leave rule (such as `.env` files, secret variables, missing lockfile, or a non-build command).

Check `<why>` in [Runs on a host](/reference/host-runs#rules-for-leaving). Set `FLEETJOBS_REMOTE=1` to allow non-build commands or lockfile-free checkouts onto a host.

## `<host> is busy (overflow is off (no ~/overflow/ENABLED))`

The host lacks `~/overflow/ENABLED` or failed a resource probe (`under 3 GB free`, `under 15 GB disk`, `CPU pressure <p>%, other processes use <n>% of the CPUs`, or `down: <ssh error>`).

Create the enable file on the host, or check memory, disk, and SSH (see [Runs on a host](/reference/host-runs#probes-and-busy-thresholds)):

```sh
ssh me@build-box 'mkdir -p ~/overflow && touch ~/overflow/ENABLED'
```

## `fj: <cmd>: command not found`

The executable is missing from `PATH`. Local-only jobs fail before queueing; jobs eligible for a host queue first and exit `127` when run. Commands `version`, `auth`, `help`, `repo`, `pr`, `issue`, and `login` add `fj here is fleetjobs, not the Forgejo CLI.`.

Install the tool, fix `PATH`, or invoke Forgejo's own binary.

## `fleetjobs: exit 137: … ran short of memory`

Local memory ran out and `systemd-oomd or the kernel` (or an external memory guard when an `oom/<scope>` marker exists) killed the job. The supervisor waits up to `FLEETJOBS_OOM_WAIT` seconds for low stalls, slice headroom, and `peak + 2 GB` free, then retries once before using the [night queue](/guide/night).

Wait for the retry, or list queued night jobs:

```sh
fj night list
```

## `dependencies for this lockfile failed to install on <host> before`

A prior dependency install for this lockfile hash failed on `<host>` (exit `203`, printing the last 15 lines of `.fleetjobs-install.log`). The cached failure returns `203` immediately so jobs fall back locally.

Read `<mirror>/.fleetjobs-install.log`, fix the host (such as missing `bwrap`), and remove `.fleetjobs-install-failed`:

```sh
ssh me@build-box 'tail -n 30 ~/overflow/mirror/home/me/app/.fleetjobs-install.log'
ssh me@build-box 'rm ~/overflow/mirror/home/me/app/.fleetjobs-install-failed'
```

## `fleetjobs: copying the checkout to <host> failed: <error>`

`rsync` failed to sync the checkout to `<host>` (exit `208`, `why: "copy failed"` in `attempts`). The host rests for a minute and the job runs locally.

Check SSH, `rsync`, and free disk space on the host:

```sh
ssh me@build-box 'command -v rsync && df -h ~'
```
