// One detached process per job: `node supervisor.mjs '<job>'`. It owns the job's record, asks the
// scheduler for a slot, runs the command and writes the final record and log line. Its stdout and
// stderr are the job's files, opened by the client that started it; fd 3 tells that client the
// record exists.
import { closeSync, openSync, readSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createOut } from "readerly";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type DirWatch, watchDir } from "./watch.ts";
import {
  admit,
  CANCELLED,
  classify,
  crowdsStall,
  duration,
  elapsedText,
  expectedWait,
  isServer,
  limitText,
  localState,
  readLocalConfig,
  runLocal,
  systemMachine,
  usageFrom,
  usageJobs,
} from "./local.ts";
import {
  eligibility,
  hostStates,
  readRemoteConfig,
  rest,
  runRemote,
  transportFor,
  withOurs,
} from "./remote.ts";
import { scheduleWithBorrow, SLOTS } from "./policy.ts";
import type { Host, Job, Mirror, QueueState } from "./schema.ts";
import {
  abandonIfIdle,
  checkSlot,
  endJob,
  errorCode,
  jobDir,
  keyedJob,
  liveJobs,
  LockReleaseError,
  type LogCursor,
  parseJob,
  pruneJobs,
  readCurrentLogDelta,
  self,
  setKey,
  shareWaits,
  startTime,
  storeDir,
  watched,
  withLock,
  writeJob,
} from "./store.ts";
import {
  localOnly,
  readTrust,
  recordConfirmation,
  recordRemote,
  rerunClass,
  trustKey,
} from "./trust.ts";

const TICK_MS = 500;
/**
 * The longest a queued job goes without looking at the queue, in ticks. A look takes the queue lock
 * and reads every live job, so in a long queue the jobs far from a slot look less often.
 */
const MAX_WAIT_TICKS = 10;
/** How often a queued job says again why it waits. */
const WAIT_REPEAT_SECONDS = Number(process.env.FLEETJOBS_WAIT_REPEAT ?? 300);
/** How long to reuse the log for fair-share usage. */
const LOG_READ_SECONDS = 10;

/** Set once the waiting line was printed, so only a job that queued says when it started. */
let waited = false;
const now = (): number => Date.now() / 1000;
const machine = systemMachine(storeDir());
const say = (line: string): void => void process.stderr.write(`fleetjobs: ${line}\n`);
/** Warnings are rendered once when the job ends. */
const out = createOut({ tool: "fleetjobs", stderrOnly: true });
const warned = new Set<string>();
const warn = (message: string): void => {
  // A waiting job reads the config on every tick.
  if (warned.has(message)) return;
  warned.add(message);
  out.warn(message);
};
// The job's files can be on a full disk. Lost output must not cost the job its result.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
function trustFailure(error: unknown): undefined {
  const code = errorCode(error);
  warn(`Could not use trust.json: ${typeof code === "string" ? code : "invalid table"}`);
  return undefined;
}
/** The job left the queue because nobody waited for it. */
const ABANDONED = 75;
/** How long the final record is tried again while the store refuses it. */
const END_RETRY_SECONDS = 300;
/** Jobs shorter than this end without a line about their time. */
const QUIET_SECONDS = 10;

// The client passes the job without an owner; this process becomes it.
let job: Job = { ...parseJob(process.argv[2]!), owner: self() };
let cancelled = false;
let run: { stop(): void } | undefined;
/** The host the scheduler placed this job on. */
let chosen: Host | undefined;

function cancel(): void {
  cancelled = true;
  run?.stop();
}
// `fj cancel` and Ctrl-C send INT. TERM comes from outside, as when systemd stops the session that
// started the job, so the caller that returns for the job reads why it has no result.
process.on("SIGTERM", () => {
  if (!cancelled && job.state !== "done")
    say(
      `job ${job.id} was stopped from outside (TERM), as when the session that started it ends, so it exits ${CANCELLED}. Run it again if you still need it.`,
    );
  cancel();
});
process.on("SIGINT", cancel);

let logged: { at: number; jobs: Job[] } | undefined;
let logCursor: LogCursor | undefined;
async function readHistory(): Promise<Job[]> {
  const at = now();
  try {
    const delta = await readCurrentLogDelta();
    logCursor = delta.cursor;
    logged = { at, jobs: usageJobs(delta.jobs, at) };
    return delta.jobs;
  } catch {
    // History improves estimates, but a failed read must not stop a job from starting.
    logCursor = undefined;
    logged = { at, jobs: [] };
    return [];
  }
}

async function refreshUsage(at: number): Promise<Job[]> {
  try {
    const delta = await readCurrentLogDelta(logCursor);
    logCursor = delta.cursor;
    const base =
      delta.reset || logged === undefined
        ? delta.jobs
        : delta.jobs.length > 0
          ? [...logged.jobs, ...delta.jobs]
          : logged.jobs;
    const jobs = usageJobs(base, at);
    logged = { at, jobs };
    return jobs;
  } catch {
    // A failed read must not stop a waiting job from taking a slot.
    logCursor = undefined;
    logged = { at, jobs: [] };
    return [];
  }
}

async function usage(): Promise<QueueState["usage"]> {
  const at = now();
  const jobs =
    logged && at >= logged.at && at - logged.at <= LOG_READ_SECONDS
      ? logged.jobs
      : await refreshUsage(at);
  return usageFrom(jobs, now());
}

const history = await readHistory();
job = { ...job, ...classify(job, history) };
let mirror: Mirror | undefined;
let trustId = "";
let stays: string | undefined;
// An unreadable table could be keeping this command local after a disagreement.
async function mustStayLocal(key: string): Promise<boolean> {
  const table = await readTrust().catch(trustFailure);
  return table === undefined || localOnly(table[key], job.argv, now());
}
async function prepareHost(mode: Job["remote"]): Promise<void> {
  const config = await readRemoteConfig(machine.configFile, warn);
  const remote = eligibility({ ...job, remote: mode }, config);
  if ("local" in remote) {
    if (config.hosts.length > 0) stays = remote.local;
    return;
  }
  trustId = trustKey(remote.rootCommit, job.argv);
  if (await mustStayLocal(trustId)) return;
  mirror = remote;
  job = { ...job, remote: mode };
}

// A light job that can start here skips inspecting the checkout and probing hosts.
const requested = job.remote;
job = { ...job, remote: "never" };
if (job.lane === "heavy" && requested !== "never") await prepareHost(requested);
await writeJob(job);
try {
  writeSync(3, "ready\n");
  closeSync(3);
} catch {
  // The client was killed while it waited for this line; the job runs on without it.
}

let exit = CANCELLED;
/** Seconds the last command ran, the span `FLEETJOBS_MAX` limits. */
let ran: number | undefined;
let timedOut = false;
let queuedAt = job.submittedAt;
const waitMs = new Map<string, number>();
let timingWrite = Promise.resolve();
function commandTiming(startedAt: number | undefined, pid?: number, scope?: string): Promise<void> {
  const { commandStartedAt: _previous, command: _ended, ...rest } = job;
  const start = pid === undefined ? undefined : startTime(pid);
  const record = {
    ...rest,
    ...(startedAt === undefined ? {} : { commandStartedAt: startedAt }),
    ...(start === undefined ? {} : { command: { pid: pid!, start, scope } }),
  };
  job = record;
  // Status is best-effort: a failed timing write must not block copy-back or job completion.
  timingWrite = timingWrite.then(async () => {
    for (;;) {
      try {
        await writeJob(record);
        return;
      } catch {
        // Only a surviving local command needs its identity published for orphan tracking.
        if (!record.command || job !== record) return;
        await sleep(50);
        if (job !== record) return;
      }
    }
  });
  return timingWrite;
}
/** Whether job.json is behind `job` because the store refused a write; the next look writes it first. */
let unsaved = false;
async function save(): Promise<void> {
  await writeJob(job).then(
    () => (unsaved = false),
    () => (unsaved = true),
  );
}
const attempts: Job["attempts"] = [];
/** The remote result that a local rerun is checked against. */
let remote: { exit: number; environment: boolean } | undefined;
// Keep tentative reports off the heap. Unlink immediately so even a killed supervisor
// releases the file, and publish through fd 1 because followers already opened stdout.
let held: number | undefined;
let outputFailed = false;
function hold(chunk: Uint8Array): void {
  if (outputFailed) return;
  try {
    if (held === undefined) {
      const file = join(jobDir(job.id), "host-stdout");
      held = openSync(file, "wx+", 0o600);
      unlinkSync(file);
    }
    writeFileSync(held, chunk);
  } catch (error) {
    // A full disk must not cost the job its result.
    outputFailed = true;
    warn(`Could not save host stdout: ${errorText(error)}`);
  }
}

function discardHeld(): void {
  if (held === undefined) return;
  try {
    closeSync(held);
  } catch (error) {
    // Delayed disk errors must not prevent a rerun or the final record.
    warn(`Could not close host stdout: ${errorText(error)}`);
  }
  held = undefined;
}

while (await takeSlot()) {
  if (waited)
    say(
      `started after ${duration(job.startedAt! - queuedAt)} in queue, limit ${limitText(job.max)}`,
    );
  waited = false;
  if (job.where === "local") {
    // Only a remote attempt can return to the queue and need this history again.
    logged = undefined;
    logCursor = undefined;
    const local = runLocal(job, machine, say, commandTiming);
    run = local;
    const result = await local.done;
    exit = result.exit;
    attempts.push(...result.attempts);
    ran = result.attempts.at(-1)?.seconds;
    timedOut = result.timedOut;
    if (remote !== undefined && exit !== CANCELLED) {
      const staysHere = await recordConfirmation(trustId, job.argv, remote, exit, now()).catch(
        trustFailure,
      );
      if (staysHere)
        say(
          remote.environment && exit !== 0
            ? "the host could not run it, so this command stays here for a day."
            : "it disagreed with the run on the host, so this command stays here for a day.",
        );
    }
    break;
  }
  const host = chosen!;
  const far = runRemote({
    store: storeDir(),
    job,
    host,
    mirror: mirror!,
    transport: transportFor(host),
    out: {
      stdout: hold,
      stderr: (chunk) => void process.stderr.write(chunk),
    },
    say,
    onRun: commandTiming,
  });
  run = far;
  const result = await far.done;
  exit = result.exit;
  attempts.push(result.attempt);
  ran = result.ran;
  timedOut = result.attempt.why === "timeout";
  if (cancelled || timedOut) break;
  if (result.rerun === "not started") {
    await rest(storeDir(), host, `it gave no result for a job (exit ${result.exit})`, now()).catch(
      () => {
        // This job stays here from now on; the next probe of the host still tells other jobs.
      },
    );
    say(
      `${host.name} gave no result for it (exit ${result.exit}), so it goes back to its place in the queue here.`,
    );
    job = { ...requeued(job), remote: "never" };
  } else {
    const table = await recordRemote(trustId, result.exit).then(readTrust).catch(trustFailure);
    // A job killed for memory on a host must not put this machine under the same pressure.
    if (result.exit === 137) break;
    const again = rerunClass(table?.[trustId], {
      exit: result.exit,
      environment: result.rerun === "environment" || table === undefined,
      roll: Math.random(),
      idle: localState(machine.proc).idle,
    });
    if (again === undefined) break;
    remote = { exit: result.exit, environment: result.rerun === "environment" };
    say(
      again === "sample"
        ? `it passed on ${host.name}; this is a spot check, so it also runs here and that result counts.`
        : `it failed on ${host.name} and the table does not trust that, so it runs here ahead of the queue.`,
    );
    job = { ...requeued(job), remote: "never", class: again };
  }
  discardHeld();
  ran = undefined;
  timedOut = false;
  queuedAt = now();
  await save();
}
if (held !== undefined) {
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    for (;;) {
      const size = readSync(held, buffer, 0, buffer.length, offset);
      if (!size) break;
      writeFileSync(1, buffer.subarray(0, size));
      offset += size;
    }
  } catch (error) {
    // Preserve the exit code even if the output file fills the disk.
    warn(`Could not publish host stdout: ${errorText(error)}`);
  } finally {
    discardHeld();
  }
}
// A cancelled local confirmation must never inherit the remote attempt’s exit code.
await finish(cancelled ? CANCELLED : exit, attempts);
process.exit(0);

/** Waits until the scheduler starts this job; false when the job was cancelled first. */
async function takeSlot(): Promise<boolean> {
  // Dev servers and watchers hold memory, not CPU: they run at once, outside the queue.
  if (isServer(job.argv)) {
    say(
      `dev servers and watchers run outside the queue (limit ${job.max}s, FLEETJOBS_MAX=0 for none).`,
    );
    while (!cancelled) {
      try {
        return await withLock(async () => {
          // A client killed before readiness may have lost its key to another submission.
          const existing = await keyedJob(job.key);
          if (existing && existing.id !== job.id) {
            cancelled = true;
            return false;
          }
          if (!existing) await setKey(job.key, job.id);
          job = { ...job, state: "running", startedAt: now(), where: "local" };
          await save();
          return !cancelled;
        });
      } catch (error) {
        if (error instanceof LockReleaseError) throw error;
        say(`waiting to register the job (${errorText(error)})`);
        await sleep(TICK_MS);
      }
    }
    return false;
  }
  // Each job removes its key when it finishes. A burst of submissions also changes keys.
  const keys = watchDir(join(storeDir(), "keys"), 100);
  try {
    return await queueUp(keys);
  } finally {
    keys.close();
  }
}

async function queueUp(keys: DirWatch): Promise<boolean> {
  let saidAt: number | undefined;
  /** The jobs of this lane the scheduler ranks before this one now; not the order they start in. */
  let ahead = 0;
  /** Keep the same snapshot for the backlog and the running jobs. */
  let running: Job[] = [];
  /** Starts the job when the scheduler gives it a slot, or returns why it waits. */
  const look = async (announce: boolean): Promise<string | undefined> => {
    if (unsaved) {
      await writeJob(job);
      unsaved = false;
    }
    // Probing a host may take seconds, so it happens before the lock.
    const config = await readRemoteConfig(machine.configFile, warn);
    const probed =
      job.remote === "never"
        ? []
        : await hostStates(storeDir(), config, transportFor, Date.now() / 1000);
    return checkSlot(job, announce ? 0 : TICK_MS, async () => {
      const jobs = await liveJobs();
      // A client killed before readiness can leave a key that another reader pruned.
      if (!jobs.some((other) => other.id === job.id)) {
        if (jobs.some((other) => other.key === job.key)) {
          cancelled = true;
          return "cancelled";
        }
        await setKey(job.key, job.id);
        jobs.push(job);
      }
      running = jobs.filter((j) => j.state === "running");
      const local = localState(machine.proc);
      // The scheduler counts time in milliseconds; records and usage are in seconds.
      const ms = (j: Job): Job => ({
        ...j,
        submittedAt: j.submittedAt * 1000,
        ...(j.startedAt === undefined ? {} : { startedAt: j.startedAt * 1000 }),
      });
      const state: QueueState = {
        now: Date.now(),
        queued: jobs.filter((j) => j.state === "queued" && !isServer(j.argv)).map(ms),
        running: running.map(ms),
        usage: await usage(),
        local,
        hosts: withOurs(probed, running),
      };
      // The config is read on every tick, so a change of slot counts applies to the next one.
      const slots = await readLocalConfig(machine.configFile, warn);
      // A cancellation can arrive while we wait for the lock or read the queue.
      if (cancelled) return "cancelled";
      const decisions = scheduleWithBorrow(
        state,
        admit("heavy", SLOTS.light, running, local, slots),
      );
      const at = decisions.findIndex((d) => d.id === job.id);
      let decision = decisions[at];
      if (decision === undefined) return "the scheduler skipped it";
      const lanes = new Map(state.queued.map((j) => [j.id, j.lane]));
      ahead = decisions.slice(0, at).filter((d) => lanes.get(d.id) === job.lane).length;
      if ("wait" in decision) {
        if (job.remote === "never") await shareWaits(decisions, state.now);
        return decision.wait;
      }
      let closed: string | undefined;
      if (decision.start === "local") {
        if (!admit(job.lane, decision.slot, running, local, slots))
          closed = "the local slots are full";
        else if (crowdsStall(job.lane, running, machine))
          closed = "memory is short here while another job runs";
      }
      if (closed !== undefined) {
        // This machine closed the slot the scheduler chose. With no local memory in its view the
        // scheduler weighs only the hosts.
        const short = { ...state, local: { ...local, memAvailableKb: 0 } };
        decision = scheduleWithBorrow(short, false).find((d) => d.id === job.id);
        if (decision === undefined || "wait" in decision || decision.start === "local")
          return [
            closed,
            ...state.hosts.flatMap((h) =>
              h.busy === undefined ? [] : [`${h.name} is busy (${h.busy})`],
            ),
          ].join(" and ");
      }
      const where = decision.start;
      if (where !== "local") {
        if (running.some((j) => j.where === where && j.worktree === job.worktree))
          return `another job of this checkout runs on ${where}`;
        chosen = config.hosts.find((h) => h.name === where);
      }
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
  };
  let warnedWaiter = false;
  let watchedAt = now();
  for (;;) {
    if (cancelled) return false;
    const tickAt = Date.now();
    const waiting = await watched(job.id).catch((error: unknown) => {
      // Only count time we know the job spent without a waiter.
      if (!warnedWaiter) {
        const code = errorCode(error);
        say(
          `cannot check who is waiting for job ${job.id} (${typeof code === "string" ? code : "read failed"}), keeping it in the queue.`,
        );
        warnedWaiter = true;
      }
      return true;
    });
    const expiration = waiting
      ? "watched"
      : await abandonIfIdle(job, now() - watchedAt, process.env).catch((error: unknown) => {
          if (error instanceof LockReleaseError) throw error;
          // Keep the job until we can confirm that no submission claimed it.
          say(
            `cannot check whether to leave the queue (${errorText(error)}), keeping this job queued.`,
          );
          return false;
        });
    if (expiration === "watched") watchedAt = now();
    else if (expiration) {
      say(
        `nobody waited for this job in ${Math.round((now() - watchedAt) / 60)} minutes, so it left the queue (exit ${ABANDONED}). Run it again if you still need it.`,
      );
      exit = ABANDONED;
      return false;
    }
    // A waiting line needs the job's current place in its lane.
    const announce = saidAt === undefined || now() - saidAt >= WAIT_REPEAT_SECONDS;
    const queued = job;
    const reason = await look(announce).catch((error: unknown) => {
      // Only exiting frees our own lock when neither unlink nor rename works.
      if (error instanceof LockReleaseError) throw error;
      // A full disk or a damaged file ends no job: the next look can work.
      job = queued;
      unsaved = true;
      return `the queue could not be read or written (${errorText(error)})`;
    });
    // Publishing the slot and releasing the lock both yield before the command starts.
    if (cancelled) return false;
    if (reason === undefined) return true;
    if (job.lane === "light" && !waited && attempts.length === 0 && requested !== "never") {
      await prepareHost(requested);
      if (mirror !== undefined) await save();
    }
    const behind =
      ahead === 0 ? "" : `, behind ${ahead} other ${job.lane} job${ahead === 1 ? "" : "s"}`;
    if (saidAt === undefined) {
      const expected = expectedWait(history, job.lane, now(), ahead, running);
      say(
        `job ${job.id} is waiting because ${reason}${behind}${stays === undefined ? "" : `, and it stays on this machine because ${stays}`}.${expected === undefined || expected < 60 ? "" : ` At the time the ${job.lane} jobs of the last hour ran, expect about ${duration(expected)} in the queue.`} If your shell gives up, \`fj wait ${job.id}\` picks it up again; \`fj status\` lists the queue.`,
      );
    }
    // The reason and the place in the queue change while a job waits, and a caller who reads only
    // the first line takes a slot's holder of an hour ago for the one that blocks it now.
    else if (announce)
      say(
        `job ${job.id} still waits after ${duration(now() - queuedAt)} because ${reason}${behind}.`,
      );
    if (announce) saidAt = now();
    waited = true;
    // One tick per job ahead. In steps, so a cancelled job still leaves within one tick.
    for (let tick = Math.min(ahead + 1, MAX_WAIT_TICKS); tick > 0 && !cancelled; tick--)
      await keys.next(TICK_MS);
    // The log has to show what kept a slot closed. Detail in brackets changes on every tick, so
    // it stays out of the key.
    const why = reason.replace(/ \([^)]*\)/g, "");
    const totalMs = (waitMs.get(why) ?? 0) + (Date.now() - tickAt);
    waitMs.set(why, totalMs);
    job = { ...job, waits: { ...job.waits, [why]: Math.round(totalMs / 100) / 10 } };
  }
}

async function finish(exit: number, attempts: Job["attempts"]): Promise<void> {
  const endedAt = now();
  // A quick job prints nothing of its own, so a test run's stderr stays the command's stderr.
  if (ran !== undefined && (ran >= QUIET_SECONDS || timedOut))
    say(`done in ${elapsedText(ran, job.max)}`);
  job = { ...job, state: "done", endedAt, exit, attempts: [...job.attempts, ...attempts] };
  // Followers stop reading stderr as soon as the job is done.
  if (warned.size > 0) out.end();
  // Without the final record the caller has no result for work that is already done.
  for (let told = false; ; told = true) {
    try {
      await endJob(job, (endedAt + END_RETRY_SECONDS) * 1000);
      break;
    } catch (error) {
      if (errorCode(error) === "ENOENT" || now() - endedAt >= END_RETRY_SECONDS) {
        say(
          `the result (exit ${exit}) is lost, because it could not be saved: ${errorText(error)}`,
        );
        return;
      }
      if (!told)
        say(
          `the command ended with exit ${exit}, but its result cannot be saved yet (${errorText(error)}). Trying again for up to ${END_RETRY_SECONDS / 60} minutes.`,
        );
      await sleep(TICK_MS);
    }
  }
  await pruneJobs(endedAt).catch(() => {
    // The next job that ends cleans up.
  });
}

/** The record of a job that goes back to the queue after an attempt elsewhere. */
function requeued(from: Job): Job {
  const { startedAt: _started, commandStartedAt: _ran, where: _where, slot: _slot, ...rest } = from;
  return { ...rest, state: "queued", requeuedAt: now() };
}
