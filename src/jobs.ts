// The client side: start a job's supervisor, follow a job's output, list and cancel jobs.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { callerEnv, eligibility, readRemoteConfig } from "./remote.ts";
import { HEAVY_DEFAULT_SECONDS, queueLane } from "./policy.ts";
import { JOB_SCHEMA, type Job, type Sinks } from "./schema.ts";
import {
  addWaiter,
  clearKey,
  configFile,
  ensureStore,
  inStore,
  jobDir,
  jobKey,
  keyedJob,
  live,
  liveJobs,
  loggedSince,
  markSubmitted,
  newId,
  ORPHAN_KILL_SECONDS,
  orphaned,
  readJob,
  setKey,
  signalOrphan,
  stopOverdue,
  storeDir,
  withLock,
} from "./store.ts";
import { watchDir } from "./watch.ts";

export interface SubmitOptions {
  cwd?: string;
  /** The caller waits for the job; it leaves the queue after 10 minutes without a waiter, not a day. */
  blocking?: boolean;
  lane?: Job["lane"];
  remote?: Job["remote"];
}

export interface WaitOptions {
  /** Receives the job's output from its start, stdout and stderr apart. */
  output?: Sinks;
}

/** The longest wait between two looks at a job; a change in its folder ends it sooner. */
const FOLLOW_MS = 200;
/** A job that prints without pause is read at most this often, which keeps the client's CPU low. */
const FOLLOW_GAP_MS = 50;
const RECENT_SECONDS = 600;

// The supervisor sits next to this module: supervisor.ts beside the source, supervisor.mjs in dist.
const here = fileURLToPath(import.meta.url);
const supervisor = join(dirname(here), `supervisor${extname(here)}`);

function placementOf(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  override?: Job["remote"],
) {
  const remote: Job["remote"] =
    override ??
    (env.FLEETJOBS_LOCAL === "1" ? "never" : env.FLEETJOBS_REMOTE === "1" ? "any" : "auto");
  return { argv, cwd, remote, ...callerEnv(env) };
}

export async function canOffload(argv: string[], cwd: string): Promise<boolean> {
  const placement = placementOf(argv, cwd, process.env);
  if (placement.remote === "never") return false;
  return !("local" in eligibility(placement, await readRemoteConfig(configFile())));
}

/** A longer setTimeout fires at once, which would stop the job as it starts. About 24 days. */
const LONGEST_TIMER_SECONDS = 2_147_483;

/** Starts a job, or returns the live job with the same working directory, argv and variables. */
export async function submitJob(
  argv: string[],
  options: SubmitOptions = {},
): Promise<{ job: Job; followed: boolean }> {
  const input = options.cwd ?? process.cwd();
  // Let the filesystem follow symlinks before stepping up to a parent.
  const cwd = input.split(sep).includes("..") ? realpathSync.native(input) : resolve(input);
  const requested = options.lane ?? "heavy";
  // The caller may change its environment while we wait for the queue lock.
  const env = { ...process.env };
  const limit = env.FLEETJOBS_MAX;
  const max =
    limit === undefined
      ? requested === "light"
        ? 300
        : HEAVY_DEFAULT_SECONDS
      : Math.min(Number(limit), LONGEST_TIMER_SECONDS);
  const lane = queueLane(requested, max);
  const placement = placementOf(argv, cwd, env, options.remote);
  const secret = new Set(placement.secretEnv);
  // A command run again with another value in a variable is another job, with its own result.
  const key = jobKey(cwd, argv, {
    ...placement.env,
    ...Object.fromEntries(Object.entries(env).filter(([name]) => secret.has(name))),
  });
  const worktree = worktreeOf(cwd);
  const repo = repoOf(worktree);
  const spec: Omit<Job, "owner"> = {
    schema: JOB_SCHEMA,
    id: newId(),
    key,
    lane,
    ...placement,
    class: "normal",
    worktree,
    ...(repo === undefined ? {} : { repo }),
    max,
    ...(options.blocking === true ? { blocking: true } : {}),
    state: "queued",
    submittedAt: Date.now() / 1000,
    attempts: [],
  };
  const store = resolve(storeDir());
  if (env.FLEETJOBS_DIR !== undefined) env.FLEETJOBS_DIR = store;
  return inStore(store, async () => {
    await ensureStore();
    // The lock stays held until the key is written, so an equal call that comes meanwhile follows.
    return withLock(async () => {
      const existing = await keyedJob(key);
      if (existing !== undefined) {
        if (existing.blocking === true && options.blocking !== true)
          await markSubmitted(existing.id);
        return { job: existing, followed: true };
      }
      // First, because a job without a key takes no part in the queue.
      await setKey(key, spec.id);
      try {
        await startSupervisor(spec, env);
      } catch (error) {
        await clearKey(key, spec.id);
        throw error;
      }
      // Once ready, the supervisor needs its key even if the client cannot read the record.
      for (let attempt = 0; ; attempt++) {
        try {
          const job = await readJob(spec.id);
          if (!job) throw new Error(`Missing record for job ${spec.id}.`);
          return { job, followed: false };
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    });
  });
}

async function startSupervisor(spec: Omit<Job, "owner">, env: NodeJS.ProcessEnv): Promise<void> {
  const dir = jobDir(spec.id);
  await mkdir(dir);
  const stdout = openSync(join(dir, "stdout"), "w");
  let stderr: number | undefined;
  let child;
  try {
    stderr = openSync(join(dir, "stderr"), "w");
    // The shell starts the supervisor and exits, so the supervisor is nobody's child: a harness
    // that stops a call at its time limit signals every descendant, and TERM cancels a job.
    child = spawn(
      "/bin/sh",
      ["-c", '"$@" &', "sh", process.execPath, supervisor, JSON.stringify(spec)],
      {
        cwd: spec.cwd,
        env,
        detached: true,
        stdio: ["ignore", stdout, stderr, "pipe"],
      },
    );
  } finally {
    closeSync(stdout);
    if (stderr !== undefined) closeSync(stderr);
  }
  await once(child, "spawn");
  // SAFETY: stdio[3] is the "pipe" asked for above, which Node gives as a readable stream.
  const pipe = child.stdio[3] as Readable;
  const ready = await new Promise<boolean>((resolve) => {
    pipe.once("data", () => resolve(true));
    pipe.once("close", () => resolve(false));
  });
  pipe.destroy();
  child.unref();
  if (!ready)
    throw new Error(
      `The supervisor for job ${spec.id} exited before it took the job; ${join(dir, "stderr")} says why.`,
    );
}

/** The nearest folder up from `cwd` that holds `.git`, which fair share counts usage by. */
export function worktreeOf(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === dirname(dir)) return cwd;
  }
}

/**
 * The git folder every worktree of a checkout's repository shares, read from the files git keeps
 * so that a submit starts no process; nothing outside git.
 */
function repoOf(worktree: string): string | undefined {
  const dotGit = join(worktree, ".git");
  try {
    const entry = statSync(dotGit);
    if (entry.isDirectory()) return realpathSync.native(dotGit);
    if (!entry.isFile()) return undefined;
    // A linked worktree's `.git` is a file that names its own folder, whose `commondir` names the shared one.
    const own = resolve(worktree, readFileSync(dotGit, "utf8").replace("gitdir: ", "").trim());
    const common = join(own, "commondir");
    const metadata = statSync(common, { throwIfNoEntry: false });
    if (!metadata) return realpathSync.native(own);
    if (!metadata.isFile()) return undefined;
    return realpathSync.native(resolve(own, readFileSync(common, "utf8").trim()));
  } catch {
    // No `.git`, or one whose repository is gone: the job runs without a sibling estimate.
    return undefined;
  }
}

/** Resolves with the job's exit code once it is done, passing its output on as it grows. */
export async function follow(id: string, output?: Sinks): Promise<number> {
  if ((await readJob(id)) === undefined) throw new Error(`No job ${id}; fj status lists the jobs.`);
  const streams: { file: FileHandle; sink: Sinks[keyof Sinks] }[] = [];
  const buffer = Buffer.alloc(65536);
  const pump = async (): Promise<void> => {
    for (const { file, sink } of streams)
      for (;;) {
        // Without a position the handle reads on from where it stopped.
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        // A copy, because a pipe write may still hold the chunk when the next read fills the buffer.
        sink(Buffer.from(buffer.subarray(0, bytesRead)));
      }
  };
  const unwatch = await addWaiter(id);
  // Watching starts before the first read, so no change slips between a read and the wait.
  const folder = watchDir(jobDir(id), FOLLOW_GAP_MS);
  let told = false;
  try {
    if (output !== undefined) {
      for (const name of ["stdout", "stderr"] as const)
        streams.push({ file: await open(join(jobDir(id), name)), sink: output[name] });
    }
    for (;;) {
      const job = (await readJob(id))!;
      await pump();
      if (job.state === "done") return job.exit!;
      if (!live(job)) {
        // The owner may have published the command or its result while we pumped output.
        const latest = await readJob(id);
        if (latest !== undefined && (latest.state === "done" || live(latest))) continue;
        throw new Error(
          `Job ${id} lost its supervisor (pid ${job.owner.pid}) before it saved a result, so it has no exit code.`,
        );
      }
      if (!told && orphaned(job)) {
        told = true;
        output?.stderr(
          Buffer.from(
            `fleetjobs: job ${id} lost its supervisor, so its result will be lost. This waits until its command ends; run it again after that.\n`,
          ),
        );
      }
      stopOverdue(job);
      // A dead supervisor sends no event, so the wait is still bounded.
      await folder.next(FOLLOW_MS);
    }
  } finally {
    folder.close();
    // A dead waiter is ignored, and cleanup must not replace the command's exit.
    await Promise.allSettled([unwatch(), ...streams.map(({ file }) => file.close())]);
  }
}

/** The live jobs and the ones that ended in the last ten minutes, oldest first. */
export async function listJobs(): Promise<Job[]> {
  await ensureStore();
  // Hold the lock across both reads so a job cannot move between them.
  const jobs = await withLock(async () => [
    ...(await loggedSince(Date.now() / 1000 - RECENT_SECONDS, "all")),
    ...(await liveJobs()),
  ]);
  return jobs.sort((a, b) => a.submittedAt - b.submittedAt);
}

/**
 * Asks the job's supervisor to stop it and resolves once the record is done. Without a supervisor
 * it stops the command itself, and resolves with a line that says so.
 */
export async function cancelJob(id: string): Promise<string | undefined> {
  const job = await readJob(id);
  if (job === undefined) throw new Error(`No job ${id}. Run fj status to list jobs.`);
  if (orphaned(job)) {
    signalOrphan(job, "SIGTERM");
    const killAt = Date.now() + ORPHAN_KILL_SECONDS * 1000;
    while (orphaned(job)) {
      if (Date.now() > killAt + ORPHAN_KILL_SECONDS * 1000)
        throw new Error(`Could not confirm that job ${id} stopped after its supervisor died.`);
      if (Date.now() > killAt) signalOrphan(job, "SIGKILL");
      await sleep(100);
    }
    return `Job ${id} had lost its supervisor. Its command is stopped now, and it has no result.`;
  }
  if (!live(job)) return;
  process.kill(job.owner.pid, "SIGINT");
  await follow(id);
}
