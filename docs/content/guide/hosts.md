---
title: Add a host
description: Connect a second Linux machine over SSH so fleetjobs can run heavy builds and tests where they finish first.
navigation.order: 4
icon: i-lucide-server
---

A host is another Linux machine that takes overflow jobs over SSH. You install no fleetjobs package on it: this machine sends the host script over SSH and runs it with `node --input-type=module -e`.

## Before you start

Install `fj` on this machine with the [Quick start](/guide/installation), and make sure this machine has `ssh` and `rsync`. On the host, install these tools:

| Tool | Requirement |
| --- | --- |
| `ssh` | Key login without a password prompt (`BatchMode=yes`, 4-second `ConnectTimeout`) |
| `node` | 22.20 or later, to run the host script |
| `rsync` | Copies the checkout in and written files back |
| `bwrap` | Required over SSH; mounts the mirror at the checkout's own path |
| `git` and project tools | Package manager and build or test tools your jobs invoke |

> [!WARNING]
> `bwrap` (bubblewrap) is required on every host reached over SSH. Without it, dependency installation fails with exit `203` and returns the job to this machine; with no install step, the job exits `127`.

::steps
### Enable overflow on the host

Verify SSH access and Node, then create `~/overflow/ENABLED`. Without that file, every probe reports the host busy.

```sh
ssh me@build-box 'node --version && mkdir -p ~/overflow && touch ~/overflow/ENABLED'
```

```text [Output]
v22.20.0
```

### Add the host to your config

Add a `hosts` entry to `~/.config/fleetjobs/config.json`. fleetjobs rereads the config on every tick, so no process needs a restart.

```json [~/.config/fleetjobs/config.json]
{
  "hosts": [
    { "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }
  ]
}
```

### Verify with a job that leaves this machine

A plain `FLEETJOBS_REMOTE=1 fj sh -c 'echo ok > out.txt'` runs locally whenever a local slot is free, prints no `fleetjobs:` line, and records `"where": "local"` in `fj status --json`.

To force one check onto the host, write a temporary config with `local.heavy`, `local.idle`, and `local.light` set to `0`:

```json [check.json]
{
  "local": { "heavy": 0, "idle": 0, "light": 0 },
  "hosts": [
    { "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }
  ]
}
```

Run the check from inside a git checkout such as `/home/me/app`:

```sh
FLEETJOBS_CONFIG=./check.json FLEETJOBS_REMOTE=1 fj sh -c 'echo ok > out.txt'
```

```text [stderr]
fleetjobs: this runs on build-box, which finishes it first: a mirror of /home/me/app with your uncommitted changes, without node_modules, .git and .env files. Files it writes are copied back.
fleetjobs: copied back 1 file(s) the job wrote on build-box.
```

Check that `out.txt` contains `ok`, and verify `"where": "build-box"` in `fj status --json`. Remove `check.json` and `out.txt` afterward.
::

## Pause or remove a host

Remove `~/overflow/ENABLED` on the host to pause it without changing your local config:

```sh
ssh me@build-box rm ~/overflow/ENABLED
```

To remove the host permanently, delete its entry from `~/.config/fleetjobs/config.json`.

## Next

- [Runs on a host](/reference/host-runs), leave rules, copy exclusions, forwarded variables, busy limits, and mirror cleanup.
- [Trust](/guide/trust), when host results stand and when they rerun locally.
- [Config file](/reference/config), every field of `hosts`, `local`, and `never`.
