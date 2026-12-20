---
title: Add a host
description: Connect a second Linux machine over SSH so fleetjobs can run heavy builds and tests where they finish first.
navigation.order: 4
icon: i-lucide-server
---

A Linux host takes overflow jobs over SSH. fleetjobs sends its script with each run.

## Before you start

Install [`fj`](/guide/installation), `ssh` and `rsync` locally. SSH has 4 seconds to connect. The host needs these tools.

| Tool | Requirement |
| --- | --- |
| SSH server | Accepts your key without a password prompt |
| `node` | 22.20 or later, to run the host script |
| `rsync` | 3.1.3 or later on both machines to detect edits within a second |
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

Edit `~/.config/fleetjobs/config.json`.

```json [~/.config/fleetjobs/config.json]
{
  "hosts": [
    { "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }
  ]
}
```

### Verify with a job that leaves this machine

`FLEETJOBS_REMOTE=1` still allows local runs. Close all local slots in a temporary `check.json` in your git checkout.

```json [check.json]
{
  "local": { "heavy": 0, "idle": 0, "light": 0, "lightExtra": 0 },
  "hosts": [
    { "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }
  ]
}
```

Run from that checkout.

```sh
FLEETJOBS_CONFIG=./check.json FLEETJOBS_REMOTE=1 fj sh -c 'echo ok > out.txt'
```

```text [stderr]
fleetjobs: this runs on build-box, which finishes it first: a mirror of /home/me/app with your uncommitted changes, without node_modules, .git and .env files. Files it writes are copied back.
fleetjobs: copied back 1 file(s) the job wrote on build-box.
```

If you see `it stays on this machine because <why>`, press Ctrl-C and check [Rules for leaving](/reference/host-runs#rules-for-leaving).

A failed install or [spot check](/guide/trust) queues a local run. If you see `the local slots are full` after a host attempt, set `local.heavy` to `1` in `check.json` to let it finish, or press Ctrl-C to cancel.

Check that `out.txt` contains `ok`. In `fj status --json`, check the completed job's `attempts` for `"where": "build-box"` and `"exit": 0`, even if the final `where` is `local`. Remove `check.json` and `out.txt`.
::

## Pause or remove a host

Remove `~/overflow/ENABLED` to pause the host without editing config:

```sh
ssh me@build-box 'rm ~/overflow/ENABLED'
```

Delete its `hosts` entry from `~/.config/fleetjobs/config.json` to remove it.

## Next

- [Runs on a host](/reference/host-runs), copy exclusions and busy limits.
- [Trust](/guide/trust), local reruns.
- [Config file](/reference/config), slot limits and host settings.
