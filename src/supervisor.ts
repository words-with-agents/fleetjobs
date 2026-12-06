// One detached process per job: `node supervisor.mjs '<job>'`. It owns the job's record, asks the
// scheduler for a slot, runs the command and writes the final record and log line. Its stdout and
// stderr are the job's files, opened by the client that started it; fd 3 tells that client the
// record exists.
import { closeSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  admit,
  CANCELLED,
  classify,
  isServer,
  localState,
  readLocalConfig,
  runLocal,
  systemMachine,
  usageFrom,
  type LocalRun,
} from "./local.ts";
import { schedule } from "./schedule.ts";
import type { Job, QueueState } from "./schema.ts";
import {
  appendLog,
  clearKey,
  liveJobs,
  loggedSince,
  parseJob,
  pruneJobs,
  self,
  storeDir,
  withLock,
  writeJob,
} from "./store.ts";

const TICK_MS = 500;
/** How long finished jobs in the log stay the basis of usage and classes before it is read again. */
const LOG_READ_SECONDS = 10;

const now = (): number => Date.now() / 1000;
const machine = systemMachine(storeDir());
const say = (line: string): void => void process.stderr.write(`heavy: ${line}\n`);

// The client passes the job without an owner; this process becomes it.
let job: Job = { ...parseJob(process.argv[2]!), owner: self() };
let cancelled = false;
let run: LocalRun | undefined;

function cancel(): void {
  cancelled = true;
  run?.stop();
}
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);

let logged: { at: number; jobs: Job[] } | undefined;
/** The finished jobs in the current log, read at most every ten seconds. */
async function history(): Promise<Job[]> {
  if (logged === undefined || now() - logged.at > LOG_READ_SECONDS)
    logged = { at: now(), jobs: await loggedSince(0) };
  return logged.jobs;
}

job = { ...job, ...classify(job, await history()) };
await writeJob(job);
try {
  writeSync(3, "ready\n");
  closeSync(3);
} catch {
  // The client was killed while it waited for this line; the job runs on without it.
}

const noAttempts: Job["attempts"] = [];
let result = { exit: CANCELLED, attempts: noAttempts };
if (await takeSlot()) {
  run = runLocal(job, machine, say);
  if (cancelled) run.stop();
  result = await run.done;
}
await finish(result.exit, result.attempts);
process.exit(0);

/** Waits until the scheduler starts this job; false when the job was cancelled first. */
async function takeSlot(): Promise<boolean> {
  // Dev servers and watchers hold memory, not CPU: they run at once, outside the queue.
  if (isServer(job.argv)) {
    say(
      `dev servers and watchers run outside the queue (limit ${job.max}s, HEAVY_MAX=0 for none).`,
    );
    job = { ...job, state: "running", startedAt: now(), where: "local" };
    await writeJob(job);
    return true;
  }
  let announced = false;
  for (;;) {
    if (cancelled) return false;
    const reason = await withLock(async () => {
      const jobs = await liveJobs();
      const running = jobs.filter((j) => j.state === "running");
      const local = localState(machine.proc);
      // The policies count time in milliseconds; records and usage are in seconds.
      const ms = (j: Job): Job => ({
        ...j,
        submittedAt: j.submittedAt * 1000,
        ...(j.startedAt === undefined ? {} : { startedAt: j.startedAt * 1000 }),
      });
      const state: QueueState = {
        now: Date.now(),
        queued: jobs.filter((j) => j.state === "queued").map(ms),
        running: running.map(ms),
        usage: usageFrom(await history(), now()),
        local,
        hosts: [],
      };
      // The config is read on every tick, so a change of slot counts applies to the next one.
      const config = await readLocalConfig(machine.configFile);
      const decision = schedule(state, "default").find((d) => d.id === job.id);
      if (decision === undefined) return "the scheduler skipped it";
      if ("wait" in decision) return decision.wait;
      if (decision.start === "local" && !admit(job.lane, decision.slot, running, local, config))
        return "the local slots are full";
      job = {
        ...job,
        state: "running",
        startedAt: now(),
        where: decision.start,
        ...(decision.slot === undefined ? {} : { slot: decision.slot }),
      };
      await writeJob(job);
      return undefined;
    });
    if (reason === undefined) return true;
    if (!announced) say(`waiting because ${reason}. See \`heavy status\`.`);
    announced = true;
    await sleep(TICK_MS);
  }
}

async function finish(exit: number, attempts: Job["attempts"]): Promise<void> {
  const endedAt = now();
  job = { ...job, state: "done", endedAt, exit, attempts: [...job.attempts, ...attempts] };
  await writeJob(job);
  await withLock(async () => {
    await clearKey(job.key, job.id);
    await appendLog(job);
  });
  await pruneJobs(endedAt);
}
