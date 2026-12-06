---
title: Introduction to fleetjobs
description: fleetjobs queues the builds and tests your agents start and runs each on the first machine with room.
navigation.order: 1
navigation.title: Introduction
icon: i-lucide-book-open
---

Many agents on one machine run their builds and tests at the same time, and the machine slows for all of them. fleetjobs puts those commands in a queue and runs each where there is room.

A job is one command with its working directory, kept as a record until it ends. A lane is the queue a job waits in, heavy or light. A slot is room on one machine for one running job.

| Piece | What it does |
| --- | --- |
| `heavy` | Runs a command and returns its exit code |
| `fleetjobs` | The same command line under the package's name |
| `fleetjobs` import | `submit`, `wait`, `status` and `cancel` for a program |
| `fleetjobs/schedule` | The scheduler, a pure function of the queue, with the log parsers and the replay |

Start with [Installation](/guide/installation), then read [how jobs are placed](/guide/placement). Agents start at [For agents](/guide/agents). The [command reference](/reference/cli) lists every flag.
