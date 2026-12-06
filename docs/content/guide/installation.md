---
title: Installation
description: Install fleetjobs with your package manager, then run a first command through the queue and check its job.
navigation.order: 2
icon: i-lucide-download
---

```sh pm
pnpm add -g fleetjobs
```

Requires Node 22.20 or later, on Linux. The local machine rules use `/proc` and systemd, and remote hosts need `ssh` and `rsync`.

## First run

::steps
### Run a command

```sh
fj pnpm test
```

The command's exit code is fj's exit code.

### Use the light lane

```sh
fj --light pnpm lint
```

### Queue and check

```sh
fj submit pnpm build
fj status
```

`submit` prints a job id. `fj wait <id>` waits for the job and returns its exit code.
::

## Next

Add a machine that can take jobs in [Remote hosts](/guide/hosts), or tune the slots in [the config file](/reference/config).

## What you get

The package installs two commands, `fleetjobs` and `fj`, that run the same program. Use `fj` in scripts and agent instructions, because it is shorter to type.
