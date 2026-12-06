// One detached process per job: `node supervisor.mjs '<job>'`. It owns the job's record, asks the
// scheduler for a slot, runs the command and writes the final record and log line. Its stdout and
// stderr are the job's files, opened by the client that started it; fd 3 tells that client the
// record exists.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, readFileSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { schedule } from "./schedule.ts";
import type { Job, QueueState } from "./schema.ts";
import {
  appendLog,
  clearKey,
  liveJobs,
  parseJob,
  pruneJobs,
  self,
  withLock,
  writeJob,
} from "./store.ts";

const TICK_MS = 500;
const KILL_AFTER_MS = 30_000;
/** A cancelled job exits as a command stopped with Ctrl-C does. */
const CANCELLED = 130;

const now = (): number => Date.now() / 1000;

// The client passes the job without an owner; this process becomes it.
let job: Job = { ...parseJob(process.argv[2]!), owner: self() };
let cancelled = false;
let child: ChildProcess | undefined;

function cancel(): void {
  cancelled = true;
  if (child?.pid === undefined || child.exitCode !== null) return;
  const group = child.pid;
  signalGroup(group, "SIGTERM");
  setTimeout(() => signalGroup(group, "SIGKILL"), KILL_AFTER_MS).unref();
}

/** The job runs in its own process group, so the signal reaches what it started too. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The whole group already ended.
  }
}
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);

await writeJob(job);
try {
  writeSync(3, "ready\n");
  closeSync(3);
} catch {
  // The client was killed while it waited for this line; the job runs on without it.
}

const exit = (await takeSlot()) ? await run() : CANCELLED;
await finish(exit);
process.exit(0);

/** Waits until the scheduler starts this job; false when the job was cancelled first. */
async function takeSlot(): Promise<boolean> {
  for (;;) {
    if (cancelled) return false;
    const started = await withLock(async () => {
      const jobs = await liveJobs();
      const running = jobs.filter((j) => j.state === "running");
      const state: QueueState = {
        now: now(),
        queued: jobs.filter((j) => j.state === "queued"),
        running,
        usage: {},
        local: localState(running),
        hosts: [],
      };
      const decision = schedule(state, "default").find((d) => d.id === job.id);
      if (decision === undefined || !("start" in decision)) return false;
      job = {
        ...job,
        state: "running",
        startedAt: now(),
        where: decision.start,
        ...(decision.slot === undefined ? {} : { slot: decision.slot }),
      };
      await writeJob(job);
      return true;
    });
    if (started) return true;
    await sleep(TICK_MS);
  }
}

/**
 * The local machine as the scheduler sees it: two heavy slots and one light slot. The machine
 * rules (pressure stall info, the config's slot counts, the night queue) replace these counts.
 */
function localState(running: Job[]): QueueState["local"] {
  const count = (lane: Job["lane"]): number =>
    running.filter((j) => j.lane === lane && j.where === "local").length;
  const meminfo = readFileSync("/proc/meminfo", "utf8");
  return {
    memAvailableKb: Number(/^MemAvailable:\s+(\d+)/m.exec(meminfo)?.[1]),
    idle: count("heavy") < 2,
    lightRoom: count("light") < 1,
  };
}

/** Runs the command here. Only local runs exist so far; a remote runner will read `job.where`. */
function run(): Promise<number> {
  if (cancelled) return Promise.resolve(CANCELLED);
  const [command, ...args] = job.argv;
  return new Promise((resolve) => {
    child = spawn(command!, args, {
      cwd: job.cwd,
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      process.stderr.write(`heavy: ${command}: ${error.message}\n`);
      resolve(error.code === "ENOENT" ? 127 : 126);
    });
    child.on("exit", (code, signal) => {
      resolve(cancelled ? CANCELLED : (code ?? 128 + constants.signals[signal!]));
    });
  });
}

async function finish(exit: number): Promise<void> {
  const endedAt = now();
  const attempt =
    job.startedAt === undefined
      ? []
      : [
          {
            where: job.where!,
            exit,
            seconds: endedAt - job.startedAt,
            ...(cancelled ? { why: "cancelled" } : {}),
          },
        ];
  job = { ...job, state: "done", endedAt, exit, attempts: [...job.attempts, ...attempt] };
  await writeJob(job);
  await withLock(async () => {
    await clearKey(job.key, job.id);
    await appendLog(job);
  });
  await pruneJobs(endedAt);
}
