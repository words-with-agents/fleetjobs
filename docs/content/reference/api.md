---
title: Library API
description: The functions and types fleetjobs exports for queueing jobs from a program, scheduling them, replaying logs and reading the job record.
navigation.order: 4
icon: i-lucide-braces
---

Three entries: `fleetjobs` queues and follows jobs, `fleetjobs/schedule` holds the scheduler and the replay, and `fleetjobs/schema` holds the types. All are ES modules for Node 22.20 or later.

## `fleetjobs`

```ts
import { cancel, status, submit, wait } from "fleetjobs";

const id = await submit(["pnpm", "test"], { lane: "heavy" });
const exit = await wait(id, { output: { stdout: write, stderr: write } });
```

### `submit(argv, options?)`

Queues a command and returns the job id as a string. While a job with the same working directory and `argv` is queued or running, it returns that job's id and starts nothing.

| Option | Default | Meaning |
| --- | --- | --- |
| `cwd` | `process.cwd()` | The working directory |
| `lane` | `"heavy"` | `"heavy"` or `"light"` |
| `remote` | from `FLEETJOBS_LOCAL` and `FLEETJOBS_REMOTE`, else `"auto"` | `"auto"`, `"any"` or `"never"` |
| `blocking` | `false` | The caller waits for the job, so it leaves the queue after 10 minutes without a waiter, not 60 |

### `wait(id, options?)`

Resolves with the job's exit code once it is done. `options.output` is `{ stdout, stderr }`, two functions that receive each chunk of the job's output as a `Uint8Array`, from the start of the job. It rejects when the id names no job, and when the job's supervisor died before the job ended.

### `status()`

Resolves with a `Job[]`: the jobs that are queued or running, and the ones that ended in the last 10 minutes, oldest first.

### `cancel(id)`

Stops the job and resolves once its record is done. It does nothing for a job that already ended, and rejects for an unknown id.

## `fleetjobs/schedule`

```ts
import { schedule } from "fleetjobs/schedule";

const decisions = schedule(state);
```

| Export | What it is |
| --- | --- |
| `schedule(state)` | Pure. Takes a `QueueState` and returns one `Decision` for each queued job |
| `explainSchedule(state)` | Pure. Returns the scheduler's decisions and, for each, a `PlacementReason`: the estimate, whether it was assumed, every place weighed with `freeAt`, `overhead`, `speed` and `finishAt` (earliest finish first), and the local memory gate when it closed this machine |
| `localPressure(proc)` | Reads `/proc/pressure` under `proc`. Gives `cpuSome`, `ioFull` and `memoryFull`, each a percent, or `null` when the kernel reports none. The slot gates still treat `null` as 100 |
| `SLOTS`, `HALF_LIFE` | The local slot names, and the half-life of the usage count in seconds |
| `replay(logs, options?)` | Runs the scheduler over `Logs` and returns a `ReplayReport`, schema `fleetjobs/replay@2` |
| `REPLAY_SCHEMA` | `"fleetjobs/replay@2"` |
| `readLogs(files)`, `defaultLogFiles()` | Read job logs, and list the ones `fj replay` reads by default |
| `parseJobs(text, file)` | Parse the text of a `log/jobs.jsonl` |
| `emptyLogs()` | An empty `Logs` to parse into |

`ReplayOptions` is `{ from?, to?, hosts? }`, where `from` and `to` are `YYYY-MM-DD` and `hosts` is a list of `{ name, slots }`. The report holds `parsed`, `assumptions`, `lanes` and `days`; run `fj replay --json` to see one.

Runs outside the queue count in `parsed.slotless`, not in lane or day waits. The report's `unplaced` field counts jobs per lane that could neither start nor leave the simulated queue at a logged deadline. Those jobs count in logged waits only.

`schedule` reads no clock, disk or network: it uses `state.now`. A `Decision` is `{ id, start, slot?, finishAt? }` to start a job in `start`, which is `"local"` or a host name, or `{ id, wait }`, where `wait` says why the job waits.

## `fleetjobs/schema`

Types and one constant: `JOB_SCHEMA`, the string `"fleetjobs/job@1"`. The types are `Job`, `QueueState`, `Decision`, `Host`, `Mirror`, `Sinks`, `Transport` and `TrustEntry`. The `Job` fields are in [the job record](/reference/job).
