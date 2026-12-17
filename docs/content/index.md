---
title: fleetjobs
description: Runs your agents' builds and tests on whichever machine finishes them first, from a library or the fj command.
layout: home
seo.title: fleetjobs · Builds on the machine that finishes first
---

::fleetjobs-hero
# Builds and tests on the machine that finishes first

Queue a command, and fleetjobs runs it on the machine that finishes it first. Your agents wait for the exit code and never pick a machine.

#agents
```text
Set up fleetjobs so every build and test runs through `fj`, following https://fleetjobs.wordswithagents.com/guide/agents
```

#humans
```sh pm
pnpm add -g fleetjobs
```

#code
```sh
fj submit --light sleep 2
fj status
```

#output
```text
1a9f6e64b9
✔ no problems 1 live, 0 done in the last 10 minutes

1a9f6e64b9  running   0s of 5m  light  /home/me/app  sleep 2
```
::

## Two lanes

Heavy jobs take one slot each and wait when none is free. Light jobs have slots of their own and run beside them.

Run `fj <cmd>` to wait for the command's exit code. Run `fj submit` and later `fj wait <id>` to carry on while the job runs. Every job outlives the call that started it. Start with the [Quick start](/guide/installation).

## The machine that finishes first

A job runs on another machine when the scheduler expects it to finish there first. Your caller never names a machine. Read [Placement](/guide/placement) for the rules, or [Add a host](/guide/hosts) to connect another machine.
