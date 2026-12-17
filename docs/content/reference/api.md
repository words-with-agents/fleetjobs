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
import { cancel, status, submit, wait } from "fleetjobs";

const id = await submit(["pnpm", "test"], { lane: "heavy" });
const exit = await wait(id, { output: { stdout: write, stderr: write } });
```

```ts [Types]
export interface SubmitOptions {
  cwd?: string; // default: process.cwd()
  lane?: "heavy" | "light"; // default: "heavy"
  remote?: "auto" | "any" | "never"; // default: FLEETJOBS_LOCAL=1 -> "never", FLEETJOBS_REMOTE=1 -> "any", else "auto"
  blocking?: boolean; // default: false (true abandons after 10 min without a waiter instead of 60)
}

export interface WaitOptions {
  output?: { stdout: (chunk: Uint8Array) => void; stderr: (chunk: Uint8Array) => void };
}
```

| Function | Returns | Behavior |
| --- | --- | --- |
| `submit(argv, options?)` | `Promise<string>` | Queues `argv` and returns its job ID. If a live job matches `cwd` and `argv`, returns that ID and starts nothing |
| `wait(id, options?)` | `Promise<number>` | Streams `stdout` and `stderr` chunks from job start when `options.output` is set, and resolves to the exit code. Rejects for unknown IDs or a dead supervisor |
| `status()` | `Promise<Job[]>` | Queued, running, and recently finished (last 10 minutes) jobs, oldest first |
| `cancel(id)` | `Promise<void>` | Stops the job and resolves once done. Does nothing if already ended; rejects with `No job <id>.` if unknown |

## `fleetjobs/schedule`

Pure scheduling and log replay. `schedule()` touches no clock, disk, or network; it uses `state.now`.

```ts
import { defaultLogFiles, readLogs, replay, schedule } from "fleetjobs/schedule";

const decisions = schedule(state);
const report = replay(readLogs(defaultLogFiles()), { hosts: [{ name: "build-box", slots: 2 }] });
```

| Export | Description |
| --- | --- |
| `schedule(state)` | Pure; takes a `QueueState` and returns a `Decision[]` |
| `explainSchedule(state)` | Pure; returns `{ decisions, reasons }` with one `PlacementReason` per queued job (`options` sorted earliest finish first) |
| `localPressure(proc)` | Reads `/proc/pressure` under `proc`; returns `{ cpuSome, ioFull, memoryFull }` as percentages or `null` (slot gates treat `null` as `100`) |
| `SLOTS`, `HALF_LIFE` | Local slot names and usage half-life (`1800` seconds) |
| `replay(logs, options?)` | Simulates `schedule()` over `Logs` and returns a `ReplayReport` (`schema: "fleetjobs/replay@2"`) |
| `REPLAY_SCHEMA` | `"fleetjobs/replay@2"` |
| `readLogs(files)`, `defaultLogFiles()` | Read log files, and list the store's `log/jobs.jsonl` plus rolled files |
| `parseJobs(text, file, logs?)` | Parses one log file's text into `Logs` (appending to `logs` if given) |
| `emptyLogs()` | Returns an empty `Logs` object |

```ts [Schedule and replay types]
export interface QueueState {
  now: number;
  queued: Job[];
  running: Job[];
  usage: Record<string, number>;
  local: { memAvailableKb: number; idle: boolean; lightRoom: boolean };
  hosts: { name: string; slots: number; running: number; busy?: string; syncSeconds: number; speed: number }[];
}

export type Decision =
  | { id: string; start: string; slot?: string; finishAt?: number }
  | { id: string; wait: string };

export interface PlacementOption {
  where: string;
  slot?: string;
  freeAt: number;
  overhead: number;
  speed: number;
  finishAt: number;
}

export interface PlacementReason {
  id: string;
  estimate: number;
  estimateAssumed: boolean;
  options: PlacementOption[];
  memory?: { needKb: number; availableKb: number };
}

export interface LoggedJob {
  end: number;
  lane: Job["lane"];
  slot: string; // local slot, "remote-<host>", "slotless", or "none"
  waited: number;
  ran: number;
  exit: number;
  worktree: string;
  cwd: string;
  command: string;
  class: Job["class"];
  estimate?: number;
  remote: Job["remote"];
}

export interface Logs {
  jobs: LoggedJob[];
  unparsed: { file: string; line: number; text: string }[];
}

export interface LaneStats {
  jobs: number;
  total: number;
  p50: number;
  p90: number;
  max: number;
}

export interface ReplayOptions {
  from?: string; // YYYY-MM-DD in local time, by job end day
  to?: string;
  hosts?: { name: string; slots: number }[];
}

export interface ReplayReport {
  schema: "fleetjobs/replay@2";
  from: string;
  to: string;
  parsed: { jobs: number; slotless: number; exit75: number; waited: number; ran: number; unparsed: number };
  assumptions: { heldHours: Record<string, number>; hosts: { name: string; slots: number; speed: number }[] };
  lanes: { heavy: { logged: LaneStats; simulated: LaneStats }; light: { logged: LaneStats; simulated: LaneStats } };
  unplaced: { heavy: number; light: number };
  days: { day: string; logged: { heavy: number; light: number }; simulated: { heavy: number; light: number } }[];
}
```

## `fleetjobs/schema`

Exports `JOB_SCHEMA` (`"fleetjobs/job@1"`) and the types `Job`, `QueueState`, `Decision`, `PlacementOption`, `PlacementReason`, `Host`, `Mirror`, `Sinks`, `Transport`, and `TrustEntry`. See [Job record and store](/reference/job) for every `Job` field.
