// The job store on disk. A job's supervisor is the only writer of its job.json; every other
// change to shared state (keys, the log) happens while one process holds queue.lock.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  appendFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { scopeActive, signalScope } from "./scope.ts";
import { JOB_SCHEMA, type Decision, type Job } from "./schema.ts";

/** The process that owns a record or the lock. */
export type Owner = Job["owner"];

export const ROLLED_LOG = /^jobs\.jsonl\.(\d+)-\d+$/;
const LOG_ROLL_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_SECONDS = 30 * 24 * 3600;
const JOB_KEEP_SECONDS = 24 * 3600;
const KEY_BATCH = 8;

// Submissions can overlap while the caller switches stores.
const submissionStore = new AsyncLocalStorage<string>();

export function inStore<T>(dir: string, run: () => T): T {
  return submissionStore.run(dir, run);
}

export function storeDir(): string {
  return (
    submissionStore.getStore() ??
    process.env.FLEETJOBS_DIR ??
    join(homedir(), ".local/state/fleetjobs")
  );
}

export function configFile(): string {
  return process.env.FLEETJOBS_CONFIG ?? join(homedir(), ".config/fleetjobs/config.json");
}

export const jobDir = (id: string): string => join(storeDir(), "jobs", id);
const jobFile = (id: string): string => join(jobDir(id), "job.json");
const keyFile = (key: string): string => join(storeDir(), "keys", key);
const logFile = (): string => join(storeDir(), "log", "jobs.jsonl");

export async function ensureStore(): Promise<void> {
  await Promise.all(
    ["jobs", "keys", "log"].map((name) => mkdir(join(storeDir(), name), { recursive: true })),
  );
}

export const newId = (): string => randomBytes(5).toString("hex");

/**
 * Equal working directory, argv and caller variables give the same key, so a second call follows
 * the first. Only the hash holds the values, which may be secrets.
 */
export function jobKey(
  cwd: string,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        cwd,
        argv,
        Object.keys(env)
          .toSorted((a, b) => (a < b ? -1 : 1))
          .map((name) => [name, env[name]]),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

function processFields(pid: number): string[] | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    // A process can exit before the open or during the read.
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH") return undefined;
    throw error;
  }
  // The command name in field 2 may hold spaces, so the fields are counted after its ")".
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

/**
 * Field 22 of /proc/<pid>/stat, in clock ticks since boot. With the pid it names one process,
 * so a pid the kernel hands to a new process does not pass for the old owner.
 */
export function startTime(pid: number): number | undefined {
  const fields = processFields(pid);
  return fields === undefined || fields[0] === "Z" ? undefined : Number(fields[19]);
}

export function self(): Owner {
  return { pid: process.pid, start: startTime(process.pid)! };
}

export function alive(owner: Owner): boolean {
  return startTime(owner.pid) === owner.start;
}

/** Only this package writes job documents, so the schema id is enough to trust the rest. */
export function parseJob(text: string): Job {
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== "object" ||
    value === null ||
    !("schema" in value) ||
    value.schema !== JOB_SCHEMA
  )
    throw new Error(`Not a ${JOB_SCHEMA} document: ${text.slice(0, 80)}`);
  // SAFETY: the schema id checked above names a document this package wrote.
  return value as Job;
}

export const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

/** Another process can remove the file between reads. Other failures must reach the caller. */
export async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** A record that does not parse was cut short when the machine lost power, so its owner is gone too. */
export async function readJob(id: string): Promise<Job | undefined> {
  const text = await readIfPresent(jobFile(id));
  if (text === undefined) return undefined;
  try {
    return parseJob(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

/** Replaces job.json in one rename, so a reader never sees half a record. Owner only. */
export async function writeJob(job: Job): Promise<void> {
  await writeAtomic(jobFile(job.id), `${JSON.stringify(job)}\n`);
}

const waitsFile = (): string => join(storeDir(), "queue.waits");

// Starts always need a fresh decision under the lock, including the owner's admission checks.
export async function shareWaits(decisions: Decision[], now: number): Promise<void> {
  if (decisions.length < 2) return;
  const waits: Record<string, string> = {};
  for (const d of decisions) if ("wait" in d) waits[d.id] = d.wait;
  await writeAtomic(waitsFile(), JSON.stringify({ now, waits })).catch(() => {
    // Without a snapshot each supervisor reads the queue itself.
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function sharedWait(id: string, tick: number): Promise<string | undefined> {
  try {
    const text = await readFile(waitsFile(), "utf8");
    const snapshot: unknown = JSON.parse(text);
    if (!isRecord(snapshot)) return;
    const { now, waits } = snapshot;
    if (typeof now !== "number" || !isRecord(waits)) return;
    const age = Date.now() - now;
    if (age >= 0 && age < tick && typeof waits[id] === "string") return waits[id];
  } catch {
    // A missing or unreadable snapshot must never block a start.
  }
}

export async function checkSlot(
  job: Job,
  tick: number,
  check: () => Promise<string | undefined>,
): Promise<string | undefined> {
  if (tick === 0 || job.remote !== "never") return withLock(check);
  // Another local supervisor may have decided our wait while we were taking the lock.
  const read = () => sharedWait(job.id, tick);
  return (await read()) ?? withLock(async () => (await read()) ?? check(), storeDir(), read);
}

const manager = () => ({ env: process.env, uid: process.getuid!(), systemctl: "systemctl" });

/** Once the leader exits, a recycled session ID alone cannot identify its children. */
function belongsToJob(pid: string, id: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8")
      .split("\0")
      .includes(`FLEETJOBS_JOB_ID=${id}`);
  } catch {
    // An exited or inaccessible process cannot prove ownership of the group.
    return false;
  }
}

/** A group can outlive its leader. Signal zero alone also counts zombies. */
function groupAlive(command: Owner, id: string): boolean {
  const leader = processFields(command.pid);
  if (leader !== undefined && Number(leader[19]) !== command.start) return false;
  try {
    process.kill(-command.pid, 0);
  } catch {
    // No such group remains.
    return false;
  }
  return readdirSync("/proc").some((name) => {
    if (!/^\d+$/.test(name)) return false;
    const fields = processFields(Number(name));
    return (
      fields !== undefined &&
      fields[0] !== "Z" &&
      Number(fields[2]) === command.pid &&
      Number(fields[3]) === command.pid &&
      Number(fields[19]) >= command.start &&
      belongsToJob(name, id)
    );
  });
}

/** The user bus can be unreachable from another login. */
function* scopeMembers(unit: string): Generator<number> {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/cgroup`, "utf8").includes(`/${unit}\n`)) yield Number(name);
    } catch {
      // Other users' processes may be hidden, and processes can exit during the scan.
    }
  }
}

function commandAlive(command: NonNullable<Job["command"]>, id: string): boolean {
  if (alive(command)) return true;
  if (command.scope === undefined) return groupAlive(command, id);
  return scopeActive(manager(), command.scope, 1000) ?? !scopeMembers(command.scope).next().done;
}

/** A command that goes on after its supervisor was killed: nobody saves its result. */
export const orphaned = (job: Job): boolean =>
  job.state !== "done" &&
  job.command !== undefined &&
  !alive(job.owner) &&
  commandAlive(job.command, job.id);

/**
 * A job holds its slot while it is not done and its owner lives, or the command its owner left
 * behind: until that ends, the same command must not start beside it.
 */
export const live = (job: Job): boolean =>
  job.state !== "done" && (alive(job.owner) || orphaned(job));

/** Signals the process group of the command that `job` left behind. */
export function signalOrphan(job: Job, signal: NodeJS.Signals): void {
  if (!orphaned(job)) return;
  const command = job.command!;
  if (command.scope !== undefined) {
    if (signalScope(manager(), command.scope, signal, 1000)) return;
    for (const pid of scopeMembers(command.scope)) {
      try {
        process.kill(pid, signal);
      } catch {
        // A scope member may exit during the scan.
      }
    }
    if (!alive(command)) return;
  }
  if (!alive(command) && !groupAlive(command, job.id)) return;
  try {
    process.kill(-command.pid, signal);
  } catch {
    // It ended just now.
  }
}

/** How long a command that got TERM without a supervisor may take to stop before KILL. */
export const ORPHAN_KILL_SECONDS = 30;

/** Without a supervisor nobody else ends the command at its time limit, so whoever reads the job does. */
export function stopOverdue(job: Job): void {
  if (job.max <= 0 || !orphaned(job)) return;
  const over = Date.now() / 1000 - job.commandStartedAt! - job.max;
  if (over > 0) signalOrphan(job, over > ORPHAN_KILL_SECONDS ? "SIGKILL" : "SIGTERM");
}

/** Whether the process that a lock or marker file names ("pid start") still runs. */
function named(text: string): boolean {
  const [pid = 0, start = 0] = text.split(" ").map(Number);
  return alive({ pid, start });
}

/**
 * Runs `fn` while holding the requested lock. The lock file is linked into place whole, so it always
 * names its holder, and a holder that died is cleared by the next caller.
 */
export async function withLock<T>(
  fn: () => Promise<T>,
  dir = storeDir(),
  whileWaiting?: () => Promise<T | undefined>,
  exitDeadline = Infinity,
  name: "queue" | "trust" = "queue",
): Promise<T> {
  const lock = join(dir, `${name}.lock`);
  const me = self();
  const tmp = `${lock}.${me.pid}.${randomBytes(3).toString("hex")}`;
  await writeFile(tmp, `${me.pid} ${me.start}`);
  try {
    for (;;) {
      try {
        await link(tmp, lock);
        break;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      if (Date.now() >= exitDeadline) throw new Error(`Timed out waiting for the ${name} lock.`);
      // The holder may release the lock between the link and this read.
      const held = await readIfPresent(lock);
      if (held !== undefined && !named(held)) {
        await clearDead(lock, tmp, held);
        continue;
      }
      await sleep(5 + Math.random() * 10);
      if (whileWaiting) {
        const result = await whileWaiting();
        if (result !== undefined) return result;
      }
    }
  } finally {
    await unlink(tmp).catch(() => {
      // `pruneLockFiles` removes it once this process ended. Throwing here would keep the lock.
    });
  }
  try {
    return await fn();
  } finally {
    await release(lock, tmp, exitDeadline);
  }
}

export class LockReleaseError extends Error {}

/** A bounded lock left behind is reclaimable once its supervisor exits. */
async function release(lock: string, tmp: string, exitDeadline: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await unlink(lock);
      return;
    } catch (error) {
      // The whole store was removed.
      if (errorCode(error) === "ENOENT" || Date.now() >= exitDeadline) return;
      if (attempt >= 4 && exitDeadline === Infinity) {
        // Move the lock aside for pruneLockFiles if only unlink is failing.
        try {
          await rename(lock, tmp + ".released");
        } catch (cause) {
          throw new LockReleaseError(`Could not release ${lock}: ${String(cause)}`, { cause });
        }
        return;
      }
      await sleep(50);
    }
  }
}

/**
 * Removes the lock of a dead holder. Waiters that saw the same holder race for a marker named
 * after it, and only the winner unlinks, after reading the lock again: a plain unlink by the
 * loser would remove the live lock the winner's caller has linked in the meantime.
 */
async function clearDead(lock: string, tmp: string, held: string): Promise<void> {
  const marker = `${lock}.clearing-${held.replace(" ", "-")}`;
  try {
    await link(tmp, marker);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    // Another waiter is clearing this holder, unless it died and left its marker: then the
    // marker goes, and the next round clears the holder.
    const clearer = await readIfPresent(marker);
    if (clearer !== undefined && !named(clearer)) await rm(marker, { force: true });
    return;
  }
  try {
    // The winner of an earlier round may have cleared it, and someone else may hold it now.
    if ((await readIfPresent(lock)) === held) await unlink(lock);
  } finally {
    await unlink(marker);
  }
}

/**
 * Deletes the files that processes killed while they waited for the lock left behind: `withLock`
 * removes its own only when it returns. A file a minute old is no longer being written, so its
 * text names its process, and a live one keeps its file.
 */
async function pruneLockFiles(now: number): Promise<void> {
  const dir = storeDir();
  for (const name of await readdir(dir)) {
    if (!/^(?:queue|trust)\.lock\.\d+\.[0-9a-f]{6}(?:\.released)?$/.test(name)) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs / 1000 < 60) continue;
    } catch {
      // Its process, or another supervisor, removed it.
      continue;
    }
    const waiter = await readIfPresent(file);
    if (waiter !== undefined && !named(waiter)) await rm(file, { force: true });
  }
}

/** The job a live key points at. Call it under the lock. */
export async function keyedJob(key: string): Promise<Job | undefined> {
  const id = await readIfPresent(keyFile(key));
  if (id === undefined) return undefined;
  const job = await readJob(id);
  if (job === undefined || !live(job)) return undefined;
  stopOverdue(job);
  return job;
}

export async function setKey(key: string, id: string): Promise<void> {
  await writeFile(keyFile(key), id);
}

/** Removes the key while it still points at `id`. Call it under the lock. */
export async function clearKey(key: string, id: string): Promise<void> {
  // No key file: liveJobs already dropped it.
  if ((await readIfPresent(keyFile(key))) === id) await unlink(keyFile(key));
}

/** Only the owner can move a live job to the log. */
export async function endJob(job: Job, exitDeadline = Infinity): Promise<void> {
  await withLock(
    async () => {
      await writeJob(job);
      await clearKey(job.key, job.id).catch(() => {
        // liveJobs drops stale keys. The final record is already saved.
      });
      // Let the next waiter see the freed slot without waiting out the tick.
      await rm(waitsFile(), { force: true }).catch(() => {
        // The snapshot also expires after one tick.
      });
      await appendLog(job).catch(() => {
        // The record holds the result. A line missing here only makes later estimates worse.
      });
    },
    storeDir(),
    undefined,
    exitDeadline,
  );
}

/**
 * The live jobs. Every live job has a key, so keys/ is the index; a key whose job ended or
 * whose owner died is removed here, which frees that job's slot. A command left without a
 * supervisor is stopped here at its time limit. Call it under the lock.
 */
export async function liveJobs(): Promise<Job[]> {
  const keys = await readdir(join(storeDir(), "keys"));
  const jobs: Job[] = [];
  // Bound open files and finish the reads before removing stale keys under the lock.
  for (let i = 0; i < keys.length; i += KEY_BATCH) {
    const batch = keys.slice(i, i + KEY_BATCH);
    const results = await Promise.allSettled(batch.map(keyedJob));
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      if (result.value === undefined) await unlink(keyFile(batch[index]!));
      else jobs.push(result.value);
    }
  }
  return jobs;
}

/** Appends the final record to log/jobs.jsonl, rolling it at 2 MB. Call it under the lock. */
async function appendLog(job: Job): Promise<void> {
  const file = logFile();
  const size = await stat(file).then(
    (s) => s.size,
    () => 0,
  );
  if (size >= LOG_ROLL_BYTES) {
    const now = Math.floor(Date.now() / 1000);
    await rename(file, `${file}.${now}-${process.pid}`);
    const dir = join(storeDir(), "log");
    for (const name of await readdir(dir)) {
      const rolled = ROLLED_LOG.exec(name);
      if (rolled && now - Number(rolled[1]) > LOG_KEEP_SECONDS) await rm(join(dir, name));
    }
  }
  // A torn append must not turn the next complete record into part of the damaged line.
  let separator = "";
  if (size > 0 && size < LOG_ROLL_BYTES) {
    try {
      const log = await open(file, "r");
      try {
        const last = Buffer.alloc(1);
        await log.read(last, 0, 1, size - 1);
        if (last[0] !== 10) separator = "\n";
      } finally {
        await log.close();
      }
    } catch {
      // An extra blank line is harmless when the last byte cannot be read.
      separator = "\n";
    }
  }
  await appendFile(file, `${separator}${JSON.stringify(job)}\n`);
}

/** The supervisor samples only the current log. Status also needs jobs from before a roll. */
export async function loggedSince(
  since: number,
  scope: "current" | "all" = "current",
): Promise<Job[]> {
  const jobs = await readLog(logFile(), since);
  if (scope === "all") {
    const dir = join(storeDir(), "log");
    const names = (await readdir(dir)).filter((name) => {
      const rolled = ROLLED_LOG.exec(name);
      return rolled !== null && Number(rolled[1]) >= Math.floor(since);
    });
    const rolled = await Promise.all(names.map((name) => readLog(join(dir, name), since)));
    for (const batch of rolled) jobs.push(...batch);
  }
  return jobs;
}

export interface LogCursor {
  ino: number;
  offset: number;
}

/**
 * Reads only the lines appended to the current job log since `cursor`. A rolled, truncated or
 * missing log resets the cursor so the caller replaces its cached window cleanly.
 */
export async function readCurrentLogDelta(
  cursor?: LogCursor,
): Promise<{ jobs: Job[]; cursor: LogCursor | undefined; reset: boolean }> {
  const file = logFile();
  let st;
  try {
    st = await stat(file);
  } catch (error) {
    // No log yet until the first job ends.
    if (errorCode(error) === "ENOENT")
      return { jobs: [], cursor: undefined, reset: cursor !== undefined };
    throw error;
  }
  if (cursor !== undefined && st.ino === cursor.ino && st.size === cursor.offset)
    return { jobs: [], cursor, reset: false };
  const incremental = cursor !== undefined && st.ino === cursor.ino && st.size > cursor.offset;
  const start = incremental ? cursor.offset : 0;
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    // Another supervisor rolled the log between stat and open.
    if (errorCode(error) === "ENOENT")
      return { jobs: [], cursor: undefined, reset: cursor !== undefined };
    throw error;
  }
  try {
    const current = await handle.stat();
    const useIncremental = incremental && current.ino === cursor.ino && current.size >= start;
    const offset = useIncremental ? start : 0;
    const length = current.size - offset;
    if (length <= 0)
      return { jobs: [], cursor: { ino: current.ino, offset }, reset: !useIncremental };
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buf, total, length - total, offset + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const chunk = buf.subarray(0, total);
    const complete = total > 0 && chunk[total - 1] === 10;
    const jobs = parseLogText(chunk.toString("utf8"), 0);
    return {
      jobs,
      cursor: complete ? { ino: current.ino, offset: offset + total } : undefined,
      reset: !useIncremental,
    };
  } finally {
    await handle.close();
  }
}

function parseLogText(text: string, since: number): Job[] {
  const jobs: Job[] = [];
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    if (end > start) {
      try {
        const job = parseJob(text.slice(start, end));
        if ((job.endedAt ?? 0) >= since) jobs.push(job);
      } catch {
        // a torn line from a crashed append; the other lines still count
      }
    }
    start = end + 1;
  }
  return jobs;
}

async function readLog(file: string, since: number): Promise<Job[]> {
  // No log yet until the first job ends.
  const text = await readIfPresent(file);
  if (text === undefined) return [];
  return parseLogText(text, since);
}

const waiterDir = (id: string): string => join(jobDir(id), "waiters");

/** Two calls in one process can stop waiting independently. */
export async function addWaiter(id: string): Promise<() => Promise<void>> {
  const me = self();
  const file = join(waiterDir(id), `${me.pid}-${me.start}-${newId()}`);
  await mkdir(waiterDir(id), { recursive: true });
  await writeFile(file, "");
  return () => rm(file, { force: true });
}

/** Whether a live process waits for the job. */
export async function watched(id: string): Promise<boolean> {
  const names = await readdir(waiterDir(id)).catch((error: unknown) => {
    // The first waiter creates the folder.
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  return names.some((name) => {
    const [pid = 0, start = 0] = name.split("-", 2).map(Number);
    return alive({ pid, start });
  });
}

/**
 * Whether a queued job nobody has waited for in `idle` seconds is given up. A job from a blocking
 * `fj <cmd>` loses its client when the shell times out, and FLEETJOBS_ABANDON replaces its 10
 * minutes. One from `fj submit` needs no client, so it stays until it runs. The day only ends a job
 * no slot will ever take, as when the config closes them all.
 */
function abandoned(job: Job, idle: number, env: NodeJS.ProcessEnv): boolean {
  return idle >= (job.blocking === true ? Number(env.FLEETJOBS_ABANDON ?? 600) : JOB_KEEP_SECONDS);
}

const submittedFile = (id: string): string => join(jobDir(id), "submitted");

/** Only the supervisor writes the record, so `fj submit` tells it this way that it was given the id of a blocking job. */
export const markSubmitted = (id: string): Promise<void> => writeFile(submittedFile(id), "");

export async function abandonIfIdle(
  job: Job,
  idle: number,
  env: NodeJS.ProcessEnv,
): Promise<boolean | "watched"> {
  const submittedExpired = idle >= JOB_KEEP_SECONDS;
  const originalExpired = abandoned(job, idle, env);
  if (!submittedExpired && (!originalExpired || existsSync(submittedFile(job.id)))) return false;

  // A concurrent submit either marks this job before we decide or finds the key free.
  return withLock<boolean | "watched">(async () => {
    const promoted =
      job.blocking === true && (await readIfPresent(submittedFile(job.id))) !== undefined;
    if (!(promoted ? submittedExpired : originalExpired)) return false;
    if (await watched(job.id)) return "watched";
    await clearKey(job.key, job.id);
    return true;
  });
}

const lastGood = new Map<string, unknown>();
const reported = new Map<string, string>();

/**
 * The file is optional. If a reload fails, keep the last good settings and warn once per
 * distinct error so a waiting job doesn't repeat the same warning on every tick.
 */
export async function readConfig(file: string, warn?: (message: string) => void): Promise<unknown> {
  try {
    const text = await readIfPresent(file);
    if (text === undefined) {
      lastGood.delete(file);
      reported.delete(file);
      return {};
    }
    const parsed: unknown = JSON.parse(text);
    lastGood.set(file, parsed);
    reported.delete(file);
    return parsed;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reported.get(file) !== reason) {
      reported.set(file, reason);
      const problem = error instanceof SyntaxError ? "does not parse" : "cannot be read";
      warn?.(
        `${file} ${problem} (${reason}); using ${lastGood.has(file) ? "its last good copy" : "the defaults"}.`,
      );
    }
    return lastGood.get(file) ?? {};
  }
}

/**
 * Deletes the folders of jobs that ended, or lost their owner, more than a day ago. Supervisors
 * that finish together prune together, so a folder may be gone by the time it is read.
 */
export async function pruneJobs(now: number): Promise<void> {
  await pruneLockFiles(now);
  const root = join(storeDir(), "jobs");
  for (const id of await readdir(root)) {
    // The detached supervisor has no work left. Avoid a thread pool round trip per folder.
    const dir = join(root, id);
    try {
      if (now - statSync(dir).mtimeMs / 1000 < JOB_KEEP_SECONDS) continue;
      const job = await readJob(id);
      if (job === undefined || !live(job)) await rm(dir, { recursive: true, force: true });
    } catch {
      // Another supervisor may have removed it. Never prune a folder of unknown age or owner, and
      // let the next job retry one that could not be removed.
    }
  }
}
