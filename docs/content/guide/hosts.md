---
title: Add a host
description: Connect a second Linux machine over SSH so fleetjobs can run heavy builds and tests where they finish first.
navigation.order: 4
icon: i-lucide-server
---

A host is another Linux machine that takes overflow jobs over SSH. Install nothing for fleetjobs on it: this machine sends the host script over SSH and runs it with `node --input-type=module -e`.

## Before you start

On this machine, install `fj` ([Quick start](/guide/installation)), `ssh` and `rsync`. fleetjobs never answers a password prompt and gives a connection 4 seconds. On the host, install:

| Tool | Requirement |
| --- | --- |
| SSH server | Accepts your key without a password prompt |
| `node` | 22.20 or later, to run the host script |
| `rsync` | Copies the checkout in and written files back |
| `bwrap` | Required over SSH; mounts the host's copy of the checkout (its mirror) at the checkout's own path |
| `git` and project tools | Package manager and build or test tools your jobs invoke |

> [!WARNING]
> `bwrap` (bubblewrap) is required over SSH. Without it, installs fail with exit `203` and return locally; with no install, jobs exit `127`.

::steps
### Enable overflow on the host

Verify SSH and Node, then create `~/overflow/ENABLED` (without it, probes report busy):

```sh
ssh me@build-box 'node --version && mkdir -p ~/overflow && touch ~/overflow/ENABLED'
```

```text [Output]
v22.20.0
```

### Add the host to your config

Add `hosts` to `~/.config/fleetjobs/config.json`. Edits apply on the next tick without a restart.

```json [~/.config/fleetjobs/config.json]
{
  "hosts": [
    { "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }
  ]
}
```

### Verify with a job that leaves this machine

A plain `FLEETJOBS_REMOTE=1 fj sh -c 'echo ok > out.txt'` runs locally when a slot is free, prints no `fleetjobs:` line, and records `"where": "local"`.

To force the run onto the host, write `check.json` in the checkout with all four `local` counts `0`:

```json [check.json]
{
  "local": { "heavy": 0, "idle": 0, "light": 0, "lightExtra": 0 },
  "hosts": [
    { "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }
  ]
}
```

Run from a git checkout such as `/home/me/app`:

```sh
FLEETJOBS_CONFIG=./check.json FLEETJOBS_REMOTE=1 fj sh -c 'echo ok > out.txt'
```

```text [stderr]
fleetjobs: this runs on build-box, which finishes it first: a mirror of /home/me/app with your uncommitted changes, without node_modules, .git and .env files. Files it writes are copied back.
fleetjobs: copied back 1 file(s) the job wrote on build-box.
```

With a lockfile, the first run also prints `fleetjobs: installing dependencies on build-box, once per lockfile` in between. If it waits with `it stays on this machine because <why>`, press Ctrl-C and see [Rules for leaving](/reference/host-runs#rules-for-leaving). Confirm `out.txt` holds `ok` and `"where": "build-box"` in `fj status --json`, then remove `check.json` and `out.txt`.
::

## Pause or remove a host

Remove `~/overflow/ENABLED` to pause the host without editing config:

```sh
ssh me@build-box 'rm ~/overflow/ENABLED'
```

Delete its `hosts` entry from `~/.config/fleetjobs/config.json` to remove it.

## Next

- [Runs on a host](/reference/host-runs), leave rules, copy exclusions, forwarded variables, busy limits, and mirror cleanup.
- [Trust](/guide/trust), when host results stand and when they rerun locally.
- [Config file](/reference/config), every field of `hosts`, `local`, and `never`.
