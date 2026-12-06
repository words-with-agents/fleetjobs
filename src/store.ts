// The job store on disk. A job's supervisor is the only writer of its job.json; every other
// change to shared state (keys, the log) happens while one process holds queue.lock.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  appendFile,
  link,
  mkdir,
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
import { JOB_SCHEMA, type Job } from "./schema.ts";

/** The process that owns a record or the lock. */
export type Owner = Job["owner"];

const LOG_ROLL_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_SECONDS = 30 * 24 * 3600;
const JOB_KEEP_SECONDS = 24 * 3600;

/** `$HEAVY_DIR`, read on every call so each test and each supervisor sees its own. */
export function storeDir(): string {
  return process.env.HEAVY_DIR ?? join(homedir(), ".local/state/fleetjobs");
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

/** Equal working directory and argv give the same key, so a second call follows the first. */
export function jobKey(cwd: string, argv: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([cwd, argv]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Field 22 of /proc/<pid>/stat, in clock ticks since boot. With the pid it names one process,
 * so a pid the kernel hands to a new process does not pass for the old owner.
 */
function startTime(pid: number): number | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined; // no such process
  }
  // The command name in field 2 may hold spaces, so the fields are counted after its ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] === "Z" ? undefined : Number(fields[19]);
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

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

export async function readJob(id: string): Promise<Job | undefined> {
  try {
    return parseJob(await readFile(jobFile(id), "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** Replaces job.json in one rename, so a reader never sees half a record. Owner only. */
export async function writeJob(job: Job): Promise<void> {
  const tmp = `${jobFile(job.id)}.${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(job)}\n`);
  await rename(tmp, jobFile(job.id));
}

/** A job still holds its slot while it is not done and its owner lives. */
export const live = (job: Job): boolean => job.state !== "done" && alive(job.owner);

/**
 * Runs `fn` while holding queue.lock. The lock file is linked into place whole, so it always
 * names its holder, and a holder that died is cleared by the next caller.
 */
export async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = join(storeDir(), "queue.lock");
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
      // The holder may release the lock between the link and this read.
      const held = await readFile(lock, "utf8").catch(() => undefined);
      const [pid = 0, start = 0] = held?.split(" ").map(Number) ?? [];
      if (held !== undefined && !alive({ pid, start })) {
        // Another caller may clear the same dead holder first; then this unlink finds nothing.
        await unlink(lock).catch(() => {});
        continue;
      }
      await sleep(5 + Math.random() * 10);
    }
  } finally {
    await unlink(tmp);
  }
  try {
    return await fn();
  } finally {
    await unlink(lock);
  }
}

/** The job a live key points at. Call it under the lock. */
export async function keyedJob(key: string): Promise<Job | undefined> {
  // No key file: no live job runs this command.
  const id = await readFile(keyFile(key), "utf8").catch(() => undefined);
  const job = id === undefined ? undefined : await readJob(id);
  return job !== undefined && live(job) ? job : undefined;
}

export async function setKey(key: string, id: string): Promise<void> {
  await writeFile(keyFile(key), id);
}

/** Removes the key while it still points at `id`. Call it under the lock. */
export async function clearKey(key: string, id: string): Promise<void> {
  // No key file: liveJobs already dropped it.
  if ((await readFile(keyFile(key), "utf8").catch(() => undefined)) === id)
    await unlink(keyFile(key));
}

/**
 * The live jobs. Every live job has a key, so keys/ is the index; a key whose job ended or
 * whose owner died is removed here, which frees that job's slot. Call it under the lock.
 */
export async function liveJobs(): Promise<Job[]> {
  const keys = await readdir(join(storeDir(), "keys"));
  const jobs: Job[] = [];
  for (const key of keys) {
    const job = await keyedJob(key);
    if (job === undefined) await unlink(keyFile(key));
    else jobs.push(job);
  }
  return jobs;
}

/** Appends the final record to log/jobs.jsonl, rolling it at 2 MB. Call it under the lock. */
export async function appendLog(job: Job): Promise<void> {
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
      const rolled = /^jobs\.jsonl\.(\d+)-\d+$/.exec(name);
      if (rolled && now - Number(rolled[1]) > LOG_KEEP_SECONDS) await rm(join(dir, name));
    }
  }
  await appendFile(file, `${JSON.stringify(job)}\n`);
}

/** The final records in the current log that ended at or after `since`. */
export async function loggedSince(since: number): Promise<Job[]> {
  // No log yet until the first job ends.
  const text = await readFile(logFile(), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map(parseJob)
    .filter((job) => (job.endedAt ?? 0) >= since);
}

/**
 * Deletes the folders of jobs that ended, or lost their owner, more than a day ago. Supervisors
 * that finish together prune together, so a folder may be gone by the time it is read.
 */
export async function pruneJobs(now: number): Promise<void> {
  const root = join(storeDir(), "jobs");
  for (const id of await readdir(root)) {
    const modified = await stat(join(root, id)).then(
      (s) => s.mtimeMs / 1000,
      () => now,
    );
    if (now - modified < JOB_KEEP_SECONDS) continue;
    const job = await readJob(id);
    if (job === undefined || !live(job)) await rm(join(root, id), { recursive: true, force: true });
  }
}
