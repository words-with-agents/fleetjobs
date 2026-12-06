---
title: Installation
description: Install fleetjobs with your package manager, then run a first command through the heavy queue and check its job.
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
heavy pnpm test
```

The command's exit code is heavy's exit code.

### Use the light lane

```sh
heavy --light pnpm lint
```

### Queue and check

```sh
heavy submit pnpm build
heavy status
```

`submit` prints a job id. `heavy wait <id>` waits for the job and returns its exit code.
::

## Next

Add a machine that can take jobs in [Remote hosts](/guide/hosts), or tune the slots in [the config file](/reference/config).

## What you get

The package installs two commands, `heavy` and `fleetjobs`, that run the same program. Use `heavy` in scripts and agent instructions, because it is shorter to type and matches the lane names.
