---
title: How jobs are placed
description: How fleetjobs decides where a queued job runs, which jobs may leave this machine, and what the local machine's rules allow.
navigation.order: 3
icon: i-lucide-git-fork
---

Every job starts as a record in the store and a supervisor process of its own. The supervisor asks the scheduler where the job should run, waits for that place to have room, then runs the job there. The scheduler is a pure function, `schedule(state)`, in the `fleetjobs/schedule` entry. It reads the queue, this machine's state and each host's state, and returns one decision for each queued job: start in a place, or wait.

## Lanes and slots

A job waits in one of two lanes. The heavy lane is the default. The light lane, chosen with `--light`, is for quick commands such as lint or one test file.

| Lane | Slots on this machine | Memory free before a job starts | Time limit |
| --- | --- | --- | --- |
| heavy | 2, a third while the machine is idle | 4 GB | 1200 s |
| light | 1, a second while CPU pressure is low | 2 GB | 300 s |

The machine counts as idle for the third heavy slot while tasks wait for a CPU under 10% of the time, wait for disk under 25% of the time, and 8 GB are free. The second light slot opens while CPU pressure is under 20% and 4 GB are free. fleetjobs reads pressure stall information from `/proc/pressure`, because the load average counts processes that wait on disk. Without it, the extra slots stay closed.

Jobs share a systemd slice with the agents' sessions, the one above `FLEETJOBS_SLICE`. A job does not start here beside another one while the slice is within 512 MB of its `MemoryMax`, or while memory is short and every task in the slice stalls on it 10% of the time or more. Memory is short when less than 4 GB is available, or when the jobs' slice or one above it is within 1 GB of its `MemoryHigh` or `MemoryMax`, not counting file cache that nothing used lately. A stall with memory free doesn't count, because Linux also reports disk throttling as a memory stall. It waits, or goes to a host. With no other job in a slot here it starts anyway, so a stall that the sessions cause slows the queue to one job at a time and never stops it.

The slot counts come from the `local` block of [the config file](/reference/config). A job over its time limit gets `TERM`, then `KILL` 30 seconds later. Raise the limit with `FLEETJOBS_MAX`.

## Order

Light jobs are placed before heavy ones. Within a lane the scheduler ranks each job by a score, and the lowest goes first. The score is the checkout's usage, plus the seconds its jobs hold a heavy slot now, minus the seconds this job has waited. A checkout is the nearest folder up that holds `.git`, and its usage is the slot seconds its heavy jobs used here lately, halved every 30 minutes. So a session that used little goes first, and waiting lowers the score. A short job, whose last runs took 30 seconds or less, starts 10 minutes ahead. A job that goes back to run here after a remote result, class `confirm`, goes before everything.

## Which jobs may leave

A job may run on a host only when all of these hold:

- It is in the heavy lane.
- `FLEETJOBS_LOCAL` is not `1`.
- The config lists at least one host.
- Its command is a build, test, typecheck or lint, such as `pnpm test`, `vitest`, `tsc` or `pnpm build`. `FLEETJOBS_REMOTE=1` lifts this for any command. A command with a word that installs, deploys, serves or drives a browser, such as `install`, `dev`, `docker` or `wrangler`, stays here unless `FLEETJOBS_REMOTE=1` is set.
- It runs inside a git checkout whose `origin` is not matched by a `never` pattern in the config.
- No argument names a path outside the checkout or under `/tmp`.
- The caller set no variable whose name holds `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `KEY`, `AUTH`, `CREDENTIAL`, `COOKIE` or `SESSION`, in any case, other than the session's own described below.
- No `.env`, `.env.*`, `.dev.vars` or `.pem` file is within four levels of the checkout's root, other than `.example`, `.sample` and `.template` files, and `.npmrc` holds no `_auth` line.
- The checkout has a `pnpm-lock.yaml` or `package-lock.json` to install from. With `FLEETJOBS_REMOTE=1`, a checkout with neither is also allowed.

A job that fails any of these runs here. While it waits for a slot here, its waiting line on stderr says why it stays.

A job that runs here gets the whole environment of the `fj` call that started it, as the command would without `fj`. A job in the [night queue](/guide/night#review-it) keeps only a few variables. A job on a host gets the variables its caller set, such as `VITEHUB_HOST=cloudflare fj pnpm build`, over the host's own environment. It does not get the ones the login, desktop, terminal, systemd, package manager or agent session set, such as `HOME`, `PATH`, `SHELL`, `SSH_*`, `XDG_*`, `LC_*`, `TERM`, `npm_*`, `CLAUDE_*` or fleetjobs's own settings such as `FLEETJOBS_MAX`: those describe this machine, and the host keeps its own. The job's record keeps the variables it forwards and only the names of secret-looking ones.

## Where it runs

The scheduler lets each job, in score order, take the place where it finishes first. For a slot here, that is when the slot frees plus the job's estimate, taken from its last runs. For a slot on a host, it is when the slot frees, plus the time to copy the checkout, plus the estimate divided by the host's `speed`. When that place is busy, the job waits for it and holds it, so a later job cannot take it first, and a later job may still start at once somewhere else. A host that is down, short of memory or disk, or busy with other work takes no jobs.

Hosts are probed over ssh at most every 15 seconds, and every 2 minutes while one is down. A host that refuses a job rests for a minute, and the job goes back to the queue here.

## Dev servers and watchers

A command with `dev`, `serve`, `preview`, `start` or `watch` in it holds memory, not CPU, and would keep a slot for its whole life. It runs at once, outside the queue, under the same time limit, with `fj` and `fj submit` alike. Its first line on stderr says so; after `fj submit`, `fj wait <id>` shows it.

## When memory runs out

Each job runs in its own systemd scope under the slice `FLEETJOBS_SLICE`, so the kernel's out-of-memory killer picks the job and not your session. A job that the kernel kills exits with 137. fleetjobs waits up to `FLEETJOBS_OOM_WAIT` seconds for the job's peak memory plus 2 GB to be free, then retries it once. A second kill queues the job for the [night queue](/guide/night).
