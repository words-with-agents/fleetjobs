// Reads the logs of past jobs: the bash heavy's `heavy.log*` and `heavy-remote.log`, and
// fleetjobs' own `log/jobs.jsonl`, into one shape the replay works from.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { JOB_SCHEMA, type Job } from "./schema.ts";

/** One finished job. Times are epoch seconds. */
export interface LoggedJob {
  end: number;
  lane: Job["lane"];
  /** The local slot (`heavy-1` to `heavy-3`, `light-1`, `light-2`), `remote-<host>`, or `none` for a job that gave up. */
  slot: string;
  waited: number;
  ran: number;
  exit: number;
  /** Which worktree the job came from, as the log names it (bash logs a hash). */
  worktree: string;
  cwd: string;
  command: string;
}

/** A job the night queue ran. */
export interface NightRun {
  end: number;
  id: string;
  exit: number;
  cwd: string;
  command: string;
}

/** One attempt on another machine, from `heavy-remote.log`. */
export interface RemoteRun {
  end: number;
  host: string;
  exit: number;
  sync: number;
  total: number;
  waited: number;
  cwd: string;
  command: string;
}

/** A host's state when it changed, as a probe saw it. */
export interface Probe {
  at: number;
  host: string;
  state: "ok" | "busy" | "down";
  detail: string;
}

/** A remote failure rerun on the local machine. */
export interface Confirm {
  at: number;
  host: string;
  localExit: number;
  remoteExit: number;
  cwd: string;
  command: string;
}

export interface Logs {
  jobs: LoggedJob[];
  night: NightRun[];
  remote: RemoteRun[];
  probes: Probe[];
  confirms: Confirm[];
  /** Lines that start like a record but match no format. */
  unparsed: { file: string; line: number; text: string }[];
}

export function emptyLogs(): Logs {
  return { jobs: [], night: [], remote: [], probes: [], confirms: [], unparsed: [] };
}

const stamp = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) /;
const jobLine =
  /^\S+ \S+ (heavy|light) (\S+) waited=(\d+) ran=(\d+) exit=(\d+) wt=([0-9a-f]+) (.*?): (.*)$/;
const nightLine = /^\S+ \S+ night (\S+) exit=(\d+) (.*?): (.*)$/;
const remoteLine = /^\S+ \S+ (\S+) rc=(\d+) sync=(\d+)s total=(\d+)s waited=(\d+) (.*?): (.*)$/;
const probeLine = /^\S+ \S+ (\S+) probe (ok|busy|down) ?(.*)$/;
const confirmLine = /^\S+ \S+ (\S+) confirm local-exit=(\d+) remote=\S+:(\d+) (.*?): (.*)$/;

/** The bash heavy's lock files under fleetjobs' slot names. */
const bashSlots = new Map([
  ["slimbook-heavy.lock", "heavy-1"],
  ["slimbook-heavy-2.lock", "heavy-2"],
  ["slimbook-heavy-3.lock", "heavy-3"],
  ["slimbook-heavy-light.lock", "light-1"],
  ["slimbook-heavy-light-2.lock", "light-2"],
]);

/** Local wall-clock time, as `date '+%F %T'` wrote it, in epoch seconds. */
function seconds(m: RegExpExecArray): number {
  const n = (i: number) => Number(m[i]);
  return new Date(n(1), n(2) - 1, n(3), n(4), n(5), n(6)).getTime() / 1000;
}

/** Parses the bash heavy's text logs. A command with newlines spans several lines; the lines after the first carry no timestamp. */
export function parseText(text: string, file: string, logs: Logs = emptyLogs()): Logs {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  // The record the next untimestamped line continues.
  let last: { command: string } | undefined;
  lines.forEach((line, index) => {
    const time = stamp.exec(line);
    if (!time) {
      if (last) last.command += `\n${line}`;
      else logs.unparsed.push({ file, line: index + 1, text: line });
      return;
    }
    const at = seconds(time);
    let m: RegExpExecArray | null;
    if ((m = jobLine.exec(line))) {
      const job: LoggedJob = {
        end: at,
        lane: m[1] === "light" ? "light" : "heavy",
        slot: bashSlots.get(m[2]!) ?? m[2]!,
        waited: Number(m[3]),
        ran: Number(m[4]),
        exit: Number(m[5]),
        worktree: m[6]!,
        cwd: m[7]!,
        command: m[8]!,
      };
      logs.jobs.push(job);
      last = job;
    } else if ((m = nightLine.exec(line))) {
      const run = { end: at, id: m[1]!, exit: Number(m[2]), cwd: m[3]!, command: m[4]! };
      logs.night.push(run);
      last = run;
    } else if ((m = remoteLine.exec(line))) {
      const run: RemoteRun = {
        end: at,
        host: m[1]!,
        exit: Number(m[2]),
        sync: Number(m[3]),
        total: Number(m[4]),
        waited: Number(m[5]),
        cwd: m[6]!,
        command: m[7]!,
      };
      logs.remote.push(run);
      last = run;
    } else if ((m = confirmLine.exec(line))) {
      const confirm: Confirm = {
        at,
        host: m[1]!,
        localExit: Number(m[2]),
        remoteExit: Number(m[3]),
        cwd: m[4]!,
        command: m[5]!,
      };
      logs.confirms.push(confirm);
      last = confirm;
    } else if ((m = probeLine.exec(line))) {
      // SAFETY: probeLine matches only "ok", "busy" or "down" here.
      logs.probes.push({ at, host: m[1]!, state: m[2] as Probe["state"], detail: m[3]! });
      last = undefined;
    } else {
      logs.unparsed.push({ file, line: index + 1, text: line });
      last = undefined;
    }
  });
  return logs;
}

/**
 * Parses `log/jobs.jsonl`: one final {@link Job} per line, its times in epoch milliseconds. A job
 * cancelled before it started has no `startedAt` and counts as given up.
 */
export function parseJobs(text: string, file: string, logs: Logs = emptyLogs()): Logs {
  text.split("\n").forEach((line, index) => {
    if (line === "") return;
    let job: unknown;
    try {
      job = JSON.parse(line);
    } catch {
      // A line cut short by a crash mid-write is reported, not fatal.
      job = undefined;
    }
    if (!isFinalJob(job)) {
      logs.unparsed.push({ file, line: index + 1, text: line });
      return;
    }
    const end = job.endedAt / 1000;
    const started = job.startedAt === undefined ? end : job.startedAt / 1000;
    logs.jobs.push({
      end,
      lane: job.lane,
      slot:
        job.startedAt === undefined
          ? "none"
          : job.where === "local"
            ? job.slot!
            : `remote-${job.where}`,
      waited: Math.round(started - job.submittedAt / 1000),
      ran: Math.round(end - started),
      exit: job.exit,
      worktree: job.worktree,
      cwd: job.cwd,
      command: job.argv.join(" "),
    });
  });
  return logs;
}

/** A job of this schema that ended. Another schema's lines count as unparsed. */
function isFinalJob(value: unknown): value is Job & { endedAt: number; exit: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    "schema" in value &&
    value.schema === JOB_SCHEMA &&
    "endedAt" in value &&
    typeof value.endedAt === "number" &&
    "exit" in value &&
    typeof value.exit === "number"
  );
}

/** The logs fleetjobs and the bash heavy write, wherever they exist on this machine. */
export function defaultLogFiles(): string[] {
  const cache = join(homedir(), ".cache");
  const store = process.env.FLEETJOBS_DIR ?? join(homedir(), ".local/state/fleetjobs");
  return [
    ...list(cache, /^heavy\.log(\..+)?$|^heavy-remote\.log$/),
    ...list(join(store, "log"), /^jobs\.jsonl/),
  ];
}

function list(dir: string, pattern: RegExp): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // A machine that never ran one of the two has no such folder.
    return [];
  }
  return names
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => join(dir, name));
}

/** Reads the given files, telling the formats apart by name. Records come back in file order. */
export function readLogs(files: readonly string[]): Logs {
  const logs = emptyLogs();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (basename(file).includes(".jsonl")) parseJobs(text, file, logs);
    else parseText(text, file, logs);
  }
  return logs;
}
