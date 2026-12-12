---
title: Remote hosts
description: Set up a host that runs your jobs over ssh, with the tools it needs, the config entry, and how the checkout is copied and checked.
navigation.order: 4
icon: i-lucide-server
---

A host is a machine that runs jobs for this one. Nothing is installed on it for fleetjobs: this machine sends a small script with each call, and the host runs it with Node.

## What a host needs

| Tool | Why |
| --- | --- |
| `ssh`, with a key and no password prompt | Every call uses `BatchMode=yes` and a 4-second connect timeout |
| `node`, 22.20 or later | Runs the host script |
| `rsync` | Copies the checkout in and the files the job wrote back |
| `bwrap` (bubblewrap) | Runs the job with the mirror mounted at the checkout's own path |
| `git`, the package manager and the tools your jobs use | The host installs dependencies and runs the command |

Without `bwrap`, the job still runs, but the mirror sits at a different path than your checkout, so absolute paths in configs and output differ.

This machine needs `ssh` and `rsync` too, and Linux with systemd for [local scopes](/guide/placement#when-memory-runs-out).

## Add a host

Add it to `~/.config/fleetjobs/config.json`:

```json
{
  "hosts": [{ "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }]
}
```

`address` is what you would pass to `ssh`. `slots` is how many jobs the host runs at once, and `speed` is its speed against this machine, where `1` is as fast. fleetjobs reads the file on every tick, so there is nothing to restart. See [the config reference](/reference/config).

Check the host from this machine with `ssh me@build-box node --version`. Then run a test job: `FLEETJOBS_REMOTE=1 fj sh -c 'echo ok > out.txt'`. When the host finishes first, `fleetjobs` prints the line `this runs on build-box` on stderr, and `out.txt` appears here.

## What a run does

1. **Probe.** The host reports its free slots and whether it is busy. It is busy under 3 GB of free memory, under 15 GB of free disk, or when CPU pressure is 40% or more while other processes use 25% or more of the CPUs. CPU used by fleetjobs' own jobs is subtracted. A host may change these limits with `FLEETJOBS_HOST_MIN_MEM_GB`, `FLEETJOBS_HOST_MIN_DISK_GB` and `FLEETJOBS_HOST_MAX_OTHERS` in its environment.
2. **Copy.** rsync copies the checkout, with uncommitted changes, to `~/overflow/mirror<checkout path>` on the host and marks the mirror used. It leaves out `node_modules`, `.git`, `.env` files, `.pem` files, and what git ignores, except `dist` and `.nuxt`.
3. **Install.** The host installs dependencies once per hash of the lockfiles and package manifests, with `pnpm install --frozen-lockfile` or `npm ci`.
4. **Run.** The job runs under `nice` and `bwrap` in a slot of the host, `~/overflow/heavy-slot-<n>` (the slot folders the old bash heavy script kept), and stops if the connection drops. It gets the variables its caller set, sent over ssh's input rather than its command line, over the host's own environment; the host keeps its own `PATH` and `HOME`. See [which jobs may leave](/guide/placement#which-jobs-may-leave). Output streams back as it comes, and `FLEETJOBS_MAX` applies.
5. **Copy back.** The host lists each file the job wrote with its SHA-256, and rsync copies them to this machine, where fleetjobs checks each one. A copy that fails or does not match turns exit 0 into exit 74.

## Mirrors on the host's disk

A mirror keeps its `node_modules` between runs, so a host's disk fills with them. On every probe and run, before it checks its own free disk, the host deletes mirrors in a background process:

- A mirror unused for three days goes, checked once an hour. Its last use is the time of its `.fleetjobs-mirror-used` file, set when it is copied to and when a job starts in it, or the folder's own time when it has none.
- Under 30 GB of free disk, the least recently used mirrors go until there is 30 GB free again. A host may change the line with `FLEETJOBS_HOST_KEEP_FREE_GB`.
- A mirror a slot runs in, and one used in the last hour, stays.

Eviction starts with the first folder on each path under `~/overflow/mirror` that holds a file. If it contains nested mirrors, their last-use markers count too, and a live slot in any of them keeps the whole folder. Deletions and failures are logged in `~/overflow/evicted.log`.

## Exit codes of a host

| Exit | Meaning |
| --- | --- |
| 200 to 205, 208, 255 | The job did not start: the host is busy or has no free slot, the mirror is missing, the install failed, the copy failed, or ssh could not connect. The host rests for a minute and the job goes back to the queue here |
| 206 | The output shows what the mirror lacks, such as `not a git repository`. The job runs here, ahead of the queue |
| 124 | The job passed `FLEETJOBS_MAX` |
| 74 | The job passed, but the files it wrote did not come back intact |

Any other code is the job's own. What happens to a failing job is in [Trust](/guide/trust).
