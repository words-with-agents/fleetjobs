// Reads the job log, `log/jobs.jsonl` in the store, into the shape the replay works from.
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JOB_SCHEMA, type Job } from "./schema.ts";
import { errorCode, isRecord, ROLLED_LOG, storeDir } from "./store.ts";

/** One finished job. Times are epoch seconds. */
export interface LoggedJob {
  end: number;
  lane: Job["lane"];
  /** The local slot, `remote-<host>`, `slotless` for a run outside the queue, or `none` if it never started. */
  slot: string;
  waited: number;
  ran: number;
  exit: number;
  worktree: string;
  cwd: string;
  command: string;
  /** The class, estimate and remote setting the record ends with. */
  class: Job["class"];
  estimate?: number;
  max?: number;
  remote: Job["remote"];
}

export interface Logs {
  jobs: LoggedJob[];
  /** Lines that hold no final job record. */
  unparsed: { file: string; line: number; text: string }[];
}

export function emptyLogs(): Logs {
  return { jobs: [], unparsed: [] };
}

/**
 * Parses `log/jobs.jsonl`: one final {@link Job} per line, its times in epoch seconds. A job
 * cancelled before it started has no `startedAt` and counts as given up.
 */
export function parseJobs(text: string, file: string, logs: Logs = emptyLogs()): Logs {
  let start = 0;
  let lineNumber = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    lineNumber++;
    if (end > start) {
      const line = text.slice(start, end);
      let job: unknown;
      try {
        job = JSON.parse(line);
      } catch {
        // A line cut short by a crash mid-write is reported, not fatal.
        job = undefined;
      }
      if (
        !isFinalJob(job) ||
        job.endedAt < job.submittedAt ||
        (job.startedAt !== undefined &&
          (job.startedAt < job.submittedAt || job.startedAt > job.endedAt))
      ) {
        logs.unparsed.push({ file, line: lineNumber, text: line });
      } else {
        const endTime = job.endedAt;
        const started = job.startedAt ?? endTime;
        logs.jobs.push({
          end: endTime,
          lane: job.lane,
          slot:
            job.startedAt === undefined
              ? "none"
              : job.where === "local"
                ? (job.slot ?? "slotless")
                : `remote-${job.where}`,
          waited: Math.round(started - job.submittedAt),
          ran: Math.round(endTime - started),
          exit: job.exit,
          worktree: job.worktree,
          cwd: job.cwd,
          command: job.argv.join(" "),
          class: job.class,
          ...(job.estimate === undefined ? {} : { estimate: job.estimate }),
          // JSON encodes non-finite limits as null, which also means unlimited.
          ...(job.max === undefined ? {} : { max: Number.isFinite(job.max) ? job.max : 0 }),
          remote: job.remote,
        });
      }
    }
    if (end === text.length) break;
    start = end + 1;
  }
  return logs;
}

/** Unlike the store, replay also reads logs supplied with --log. */
function isFinalJob(job: unknown): job is Job & { endedAt: number; exit: number } {
  return (
    isRecord(job) &&
    job.schema === JOB_SCHEMA &&
    Number.isFinite(job.endedAt) &&
    Number.isFinite(job.exit) &&
    Number.isFinite(job.submittedAt) &&
    (job.startedAt === undefined
      ? job.where === undefined && job.slot === undefined
      : Number.isFinite(job.startedAt) &&
        typeof job.where === "string" &&
        (job.slot === undefined || typeof job.slot === "string")) &&
    (job.estimate === undefined || Number.isFinite(job.estimate)) &&
    (job.lane === "heavy" || job.lane === "light") &&
    typeof job.cwd === "string" &&
    typeof job.worktree === "string" &&
    typeof job.class === "string" &&
    typeof job.remote === "string" &&
    Array.isArray(job.argv) &&
    job.argv.every((arg) => typeof arg === "string")
  );
}

/** The store's job logs, the current one and the rolled ones. */
export function defaultLogFiles(): string[] {
  const dir = join(storeDir(), "log");
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // A store that never finished a job has no log folder.
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter(
      (entry) => entry.isFile() && (entry.name === "jobs.jsonl" || ROLLED_LOG.test(entry.name)),
    )
    .map((entry) => join(dir, entry.name))
    .sort();
}

/** Reads the given job logs. Records come back in file order. */
export function readLogs(files: readonly string[]): Logs {
  const logs = emptyLogs();
  for (const file of files) parseJobs(readFileSync(file, "utf8"), file, logs);
  return logs;
}
