---
title: Quick start
description: Install fleetjobs, run your first command through the queue, submit a background job, and verify its exit code.
navigation.order: 2
icon: i-lucide-download
---

Install `fj`, run a command through the queue, and check its status and exit code in four steps.

## Before you start

- Linux (local slot rules read `/proc` and `/sys/fs/cgroup`).
- Node 22.20 or later.
- A systemd user manager is optional (without one, jobs run without a scope).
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

Put `fj` before a build or test: `fj pnpm test`. For a quick command such as lint, add `--light`: `fj --light pnpm lint`. Standard output, standard error, and the exit code pass through unchanged.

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
4af365f5cd
✔ no problems 1 live, 1 done in the last 10 minutes

b618ababb5  exit 3        0s  heavy  /home/me/app  sh -c echo out; echo err >&2; exit 3
4af365f5cd  running   0s of 5m  light  /home/me/app  sleep 2
```

A coding agent gets the same lines with the first one written as `fleetjobs status: ok. no problems 1 live, 1 done in the last 10 minutes.`

### Wait for the job and check its exit code

Pass the ID from `fj submit` to `fj wait`, which streams the job's output from its start and returns its exit code, then check `$?`.

```sh
fj wait 4af365f5cd
echo $?
```

```text [Output]
0
```
::

## Next

- [Set up your agents](/guide/agents), hand `fj` to your coding agents via `AGENTS.md` or the skill.
- [Add a host](/guide/hosts), offload heavy builds and tests to another machine over SSH.
