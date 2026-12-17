---
title: Introduction
description: What fleetjobs is, its core terms, how to install and run one job, and when to use another tool.
navigation.order: 1
icon: i-lucide-book-open
---

Coding agents on one Linux machine run builds and tests at once and slow everything down. This tool queues those commands and runs each on the first worker with room.

- **Job**: one command (`argv`) and folder (`cwd`); its record stays after it ends (`fj status` lists it for 10 minutes, and its folder deletes after a day).
- **Lane**: the queue a job waits in, `heavy` or `light`.
- **Slot**: room on one worker for one running job.
- **Worker** and **host**: a worker runs jobs; a host is another worker.
- **Replay**: running the scheduler over past logs to compare policies.

```sh pm
pnpm add -g fleetjobs
```

```sh
fj submit --light sleep 2
fj status
```

```text [Output]
b24d675b31
b24d675b31  running   0s of 5m  light  /home/me/app  sleep 2
```

The package installs `fj` and `fleetjobs` (the same CLI) and exports the [Library API](/reference/api).

## When to use it

- Several coding agents share one Linux machine.
- Another Linux machine over SSH takes overflow jobs.

Use something else on macOS or Windows, or with one agent running one command at a time.

## Next

- [Quick start](/guide/installation), install `fj` and check a queued job.
- [Set up your agents](/guide/agents), add `AGENTS.md` or the skill.
- [Commands](/reference/cli), every command, flag, and exit code.
