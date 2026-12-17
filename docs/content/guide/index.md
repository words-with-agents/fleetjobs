---
title: Introduction
description: See what fleetjobs queues, learn its four core terms, and decide when to use another tool.
navigation.order: 1
icon: i-lucide-book-open
---

Coding agents on one Linux machine run builds and tests at once and slow each other down. fleetjobs queues them and runs each on the machine that finishes it first.

- **Job**: one command (`argv`) and folder (`cwd`); its record stays after it ends (`fj status` lists it for 10 minutes, deleted after a day).
- **Lane**: the queue a job waits in, `heavy` or `light`.
- **Slot**: room on one machine for one running job.
- **Host**: another Linux machine that takes jobs over SSH. This machine and each host are workers.

```sh
fj pnpm test
```

## When to use it

- Several coding agents share one Linux machine.
- Another Linux machine over SSH takes overflow jobs.

Use something else on macOS or Windows, or with one agent at a time.

## Next

- [Quick start](/guide/installation), install `fj` and check a job.
- [Set up your agents](/guide/agents), add `AGENTS.md` or the skill.
- [Commands](/reference/cli), commands, flags, and exit codes.
