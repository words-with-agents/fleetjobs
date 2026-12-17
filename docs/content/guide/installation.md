---
title: Quick start
description: Install fleetjobs, run your first command through the queue, submit a background job, and verify its exit code.
navigation.order: 2
icon: i-lucide-download
---

Install `fj`, run a command through the queue, and check its status and exit code in four steps.

::callout{title="Ask your coding agent to set it up"}
```text
Set up fleetjobs so every build and test runs through `fj`, following https://fleetjobs.wordswithagents.com/guide/agents
```
::

## Before you start

- Linux (local slot rules read `/proc` and `/sys/fs/cgroup`).
- Node 22.20 or later.
- A systemd user manager is optional; when present, each local job runs in its own scope, and without one jobs run without a scope.
- `ssh` and `rsync` on this machine if you later [add a host](/guide/hosts).

::steps
### Install fleetjobs

Install the package globally. It provides `fj` and `fleetjobs`, which run the same program.

```sh pm
pnpm add -g fleetjobs
```

Check the installed version:

```sh
fj --version
```

```text [Output]
0.2.1
```

### Run a command

Prefix a heavy command such as `fj pnpm test` with `fj`, or add `--light` for a quick check such as `fj --light pnpm lint`. Standard output, standard error, and the exit code pass through unchanged.

```sh
fj sh -c "echo out; echo err >&2; exit 3"
echo $?
```

```text [Output]
out
err
3
```

A job that starts right away and finishes in under 10 seconds prints no `fleetjobs:` lines.

### Queue a job and inspect it

Start a detached job with `fj submit`, then list the queue with `fj status`.

```sh
fj submit --light sleep 2
fj status
```

```text [Output]
b24d675b31
b24d675b31  running   0s of 5m  light  /home/me/app  sleep 2
```

### Wait for the job and check its exit code

Pass the ID from `fj submit` to `fj wait`, then check the exit code.

```sh
fj wait b24d675b31
echo $?
```

```text [Output]
0
```

`fj wait` streams the job's output from its start and returns the command's exit code.
::

## Next

- [Set up your agents](/guide/agents), hand `fj` to your coding agents via `AGENTS.md` or the skill.
- [Add a host](/guide/hosts), offload heavy builds and tests to another machine over SSH.
- [Placement](/guide/placement), how the scheduler assigns slots and picks a worker.
- [Config file](/reference/config), adjust local slot limits and configure hosts.
