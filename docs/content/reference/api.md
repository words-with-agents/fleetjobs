---
title: Library API
description: Functions and TypeScript types exported from fleetjobs, fleetjobs/schedule, and fleetjobs/schema for ES modules on Node 22.20+.
navigation.order: 6
icon: i-lucide-braces
---

fleetjobs exports three ES module entry points for Node 22.20 or later: `fleetjobs`, `fleetjobs/schedule`, and `fleetjobs/schema` (plus `fleetjobs/package.json`).

## `fleetjobs`

Queue, follow, inspect, and cancel jobs from Node. Unlike the CLI, `submit()` runs no `store prune` refusal, command-not-found check, or stdin warning.

```ts
import { submit, wait } from "fleetjobs";

const id = await submit(["pnpm", "test"]);
const exit = await wait(id, {
  output: {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  },
});
```

```ts [Types]
export interface SubmitOptions {
  cwd?: string; // default: process.cwd()
  lane?: "heavy" | "light"; // default: "heavy"
  remote?: "auto" | "any" | "never"; // default: FLEETJOBS_LOCAL=1 -> "never", FLEETJOBS_REMOTE=1 -> "any", else "auto"
  blocking?: boolean; // default: false (true abandons after 10 min without a waiter instead of 60)
}

export interface WaitOptions {
  output?: { stdout: (chunk: Uint8Array) => unknown; stderr: (chunk: Uint8Array) => unknown };
}
```

| Function | Returns | Behavior |
| --- | --- | --- |
| `submit(argv, options?)` | `Promise<string>` | Queues `argv` and returns its ID; matching live `cwd` and `argv` returns that ID |
| `wait(id, options?)` | `Promise<number>` | Streams `stdout`/`stderr` chunks from start if `options.output` is set, and reads on once a promise a callback returns resolves; resolves to exit code; rejects if unknown or supervisor died |
| `status()` | `Promise<Job[]>` | Queued, running, and last-10-minute finished jobs, oldest first |
| `cancel(id)` | `Promise<void>` | Stops job and resolves once done; no-op if ended; rejects `No job <id>.` if unknown |

## `fleetjobs/schedule`

Pure scheduling and log replay. `schedule()` touches no clock, disk, or network; it uses `state.now`.

```ts
import { defaultLogFiles, readLogs, replay } from "fleetjobs/schedule";

const report = replay(readLogs(defaultLogFiles()), {
  hosts: [{ name: "build-box", slots: 2 }],
});
```

| Export | Description |
| --- | --- |
| `schedule(state)` | Pure; takes `QueueState` and returns `Decision[]` |
| `explainSchedule(state)` | Pure; returns `{ decisions, reasons }` with `PlacementReason` (`estimate`, `estimateAssumed`, earliest-first `options` with `freeAt`/`finishAt` in epoch ms, `overhead` in s, `speed` ratio, `memory`) |
| `localPressure(proc)` | Reads `/proc/pressure` under `proc`; returns `{ cpuSome, ioFull, memoryFull }`, each a percentage or `null` (gates treat `null` as `100`) |
| `SLOTS`, `HALF_LIFE` | Local slot names and usage half-life (`1800` s) |
| `replay(logs, options?)` | Simulates `schedule()` over `Logs`; returns `ReplayReport` (`fleetjobs/replay@2`) |
| `readLogs(files)`, `defaultLogFiles()` | Read logs and list the current and rolled job logs (`Logs`: `jobs` in epoch s with `slot` as local slot, `remote-<host>`, `slotless`, or `none`; `unparsed` `{ file, line, text }[]`) |
| `parseJobs(text, file, logs?)` | Parses one log file into `Logs` (appends to `logs` if given) |

```ts [Replay types]
export interface ReplayOptions {
  from?: string; // first day to replay, YYYY-MM-DD in local time, by job end day
  to?: string; // last day to replay, YYYY-MM-DD in local time, by job end day
  hosts?: { name: string; slots: number }[];
}

export interface ReplayReport {
  schema: "fleetjobs/replay@2";
  from: string; // first day in window
  to: string; // last day in window
  parsed: {
    jobs: number; // finished jobs parsed in window
    slotless: number; // jobs that ran outside the queue (dev servers and watchers)
    exit75: number; // jobs with exit 75 (abandoned or command's own)
    waited: number; // total logged wait, in seconds
    ran: number; // total logged run time, in seconds
    unparsed: number; // lines holding no finished job
  };
  assumptions: {
    heldHours: Record<string, number>; // hours each slot was held by something the log does not name
    hosts: { name: string; slots: number; speed: number }[]; // speed worked out by replay, copy time included
  };
  lanes: {
    // LaneStats: jobs count, plus total, p50, p90, max waits in seconds
    heavy: { logged: LaneStats; simulated: LaneStats };
    light: { logged: LaneStats; simulated: LaneStats };
  };
  unplaced: { heavy: number; light: number }; // queued jobs per lane the replay could not place
  days: { day: string; logged: { heavy: number; light: number }; simulated: { heavy: number; light: number } }[]; // daily wait seconds
}
```

`fleetjobs/schedule` also exports the types `LoggedJob`, `Logs`, `LaneStats`, `PlacementOption`, and `PlacementReason`; their full definitions are in the package's `.d.mts`.

## `fleetjobs/schema`

Exports `JOB_SCHEMA` (`"fleetjobs/job@1"`), `QueueState`, and `Decision`. Unlike `Job` records from `status()` (epoch seconds), timestamps in `QueueState` and `Decision` are epoch milliseconds.

```ts [Scheduler types]
export interface QueueState {
  now: number; // current time, in epoch milliseconds
  queued: Job[]; // submittedAt in epoch milliseconds
  running: Job[]; // submittedAt and startedAt in epoch milliseconds
  usage: Record<string, number>; // decayed local heavy seconds per checkout
  local: { memAvailableKb: number; idle: boolean; lightRoom: boolean }; // free memory in kB and extra-slot gates
  hosts: {
    name: string;
    slots: number;
    running: number;
    busy?: string; // probe busy reason when unavailable
    syncSeconds: number; // estimated copy time, in seconds
    speed: number; // speed relative to this machine
  }[];
}

export type Decision =
  | { id: string; start: string; slot?: string; finishAt?: number } // start is "local" or a host name; finishAt is epoch milliseconds
  | { id: string; wait: string }; // wait is the waiting reason
```

The other exported types (`Job`, `PlacementOption`, `PlacementReason`, `Host`, `Mirror`, `Sinks`, `Transport`, and `TrustEntry`) live in the package's `.d.mts`; see [Job record and store](/reference/job) for every `Job` field.
