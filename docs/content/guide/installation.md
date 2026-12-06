---
title: Installation
description: Install fleetjobs with your package manager, then run a first command through the heavy queue and check its job.
navigation.order: 2
icon: i-lucide-download
---

```sh pm
pnpm add -g fleetjobs
```

Requires Node 22.20 or later.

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
::

## What you get

The package installs two commands, `heavy` and `fleetjobs`, that run the same program. Use `heavy` in scripts and agent instructions, because it is shorter to type and matches the lane names.
