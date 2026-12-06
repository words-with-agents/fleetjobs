---
title: fleetjobs
description: Runs your agents' builds and tests on whichever machine finishes them first, from a library or the heavy command.
layout: home
seo.title: fleetjobs · Builds on the machine that finishes first
---

::fleetjobs-hero
# Builds and tests on the machine that finishes first

Queue a command, and fleetjobs runs it on the first machine with room. Your agents wait for the exit code and never pick a machine.

#agents
```text
Install fleetjobs as a dependency.
Read https://fleetjobs.loadsheet.dev/guide/agents, then run every build and test through `heavy <command>`.
```

#humans
```sh pm
pnpm add -g fleetjobs
```

#code
```sh
heavy submit --light sleep 2
heavy status
```

#output
```text
b24d675b31
b24d675b31  running       0s  light  /tmp/app  sleep 2
```
::

## Two lanes

Heavy jobs take a slot each and wait their turn. Light jobs run beside them.

An agent that needs the result calls `heavy <command>` and gets the command's exit code. One that wants to carry on calls `heavy submit`, then `heavy wait <id>` later. A job outlives the call that started it.

## The machine that finishes first

A build or test may run on another machine when it finishes there first. fleetjobs copies the checkout, runs the job under `bwrap` over ssh and copies back the files it wrote, checked by checksum. See [how jobs are placed](/guide/placement) and [remote hosts](/guide/hosts).
