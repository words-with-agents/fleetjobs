// The command line behind `src/cli.ts`, loaded only when the run needs more than `--version`.
import { fstatSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  createOut,
  failure,
  FailureError,
  readerFlags,
  resolveProfile,
  type Out,
  type Renderer,
} from "readerly";
import { duration, isServer, limitText, notFound, refusal } from "./local.ts";
import { cancelJob, canOffload, follow, listJobs, submitJob, worktreeOf } from "./jobs.ts";
import { defaultLogFiles, readLogs } from "./log.ts";
import { REPLAY_SCHEMA, replay, replayText } from "./replay.ts";
import { decideNight, listNight, runNight, showNight } from "./night.ts";
import type { Job } from "./schema.ts";
import { storeDir } from "./store.ts";
import { version } from "./version.ts";

const usage = `fleetjobs: runs builds and tests where they finish first.

Usage:
  fj [--light] <cmd>                  run a command, wait, return its exit code
  fj submit [--light] <cmd>           queue a command and print its job id
  fj wait <id>                        wait for a job and return its exit code
  fj cancel <id> [--json]             stop a job
  fj status [--json]                  list queued, running and recent jobs
  fj night [list|run]                 list or run queued and accepted jobs
  fj night <accept|reject|show> <id>  manage one night job
  fj replay [options] [--json]        run the scheduler over the job log

A job outlives the fleetjobs that started it: Ctrl-C cancels it, a killed
fleetjobs leaves it running, and fj wait <id> picks it up again. Stdin is not
passed to the job. A non-empty file redirected to stdin gets a warning; pipes
are not checked.

A job from fj submit stays in the queue until it runs, with or without
fj wait <id>. One that no slot takes in a day leaves with exit 75. A queued
fj <cmd> whose caller was killed leaves with exit 75 after 10 minutes, or the
seconds in FLEETJOBS_ABANDON. A job that already runs is never dropped.

A job killed for memory here is retried once if memory frees up in time. If
not, or the retry is killed too, the job is queued for the night (fj night). A
dev server or watcher is neither retried nor queued. Start a job that must not
run later with FLEETJOBS_NIGHT_RUN=1: a memory kill then ends it with exit 137,
with no retry and no night run.

A build, test, typecheck or lint may run on another machine, in a copy of the
checkout without node_modules, .git, .env files and what git ignores. Start a
job that needs those files with FLEETJOBS_LOCAL=1 to keep it here.

Options:
  --light          use the light lane
  --format <fmt>   choose text, agent, json or jsonl
  --json           print the document as JSON
  --version        print the version

Replay options:
  --log <file>     job log to read, repeatable (default: current & rolled logs)
  --from <day>     first day to replay (YYYY-MM-DD)
  --to <day>       last day to replay (YYYY-MM-DD)
  --host <h:n>     host with n slots for the scheduler, repeatable
`;

const options = {
  light: { type: "boolean" },
  log: { type: "string", multiple: true },
  from: { type: "string" },
  to: { type: "string" },
  host: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

/** Commands whose arguments are fleetjobs' own; any other first word starts a command to run. */
const commands = ["submit", "wait", "cancel", "status", "night", "replay"];

const STATUS_SCHEMA = "fleetjobs/status@1";
/** A lane whose oldest queued job has waited this long is reported as slow. */
const SLOW_LANE_SECONDS = 900;

function usageError(message: string, fix = "Run fleetjobs --help for the options."): FailureError {
  return new FailureError(failure("usage", message, { fix }));
}

const valueFlags = [
  "--format",
  "--input",
  "--max-chars",
  ...Object.entries(options)
    .filter(([, option]) => option.type === "string")
    .map(([key]) => `--${key}`),
];

/** Skip option values before the command, then leave all of the job's arguments alone. */
function splitAtCommand(args: readonly string[]): [string[], string[]] {
  let at = 0;
  while (args[at]?.startsWith("-")) {
    const flag = args[at++]!;
    if (flag === "--") break;
    if (valueFlags.includes(flag) && !args[at]?.startsWith("--")) at++;
  }
  return [args.slice(0, at), args.slice(at)];
}

/** Runs one invocation and returns its exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const [lead, rest] = splitAtCommand(argv);
  const explicitCommand = lead.at(-1) === "--";
  const word = rest[0];
  const name =
    word === undefined ? undefined : !explicitCommand && commands.includes(word) ? word : "run";
  let ownArgs = lead;
  let cmd: string[] = [];
  if (name === "run") cmd = rest;
  else if (name === "submit") {
    const [own, after] = splitAtCommand(rest.slice(1));
    ownArgs = [...lead, ...own];
    cmd = after;
  } else ownArgs = [...lead, ...rest.slice(1)];

  const flags = readerFlags(ownArgs);
  const out = createOut<object>({
    tool: "fleetjobs",
    ...(name === undefined ? {} : { command: name }),
    version: version(),
    schema:
      name === "status" ? STATUS_SCHEMA : name === "replay" ? REPLAY_SCHEMA : "fleetjobs/result@1",
    argv: ownArgs,
    renderers: { json },
    // run, submit and wait print the job's output or id on stdout; fleetjobs' own lines go to stderr.
    stderrOnly: name !== "status" && name !== "replay" && name !== "night" && name !== "cancel",
  });
  try {
    // createOut saves a bad flag for out.end(), which may run after a job starts or never run.
    resolveProfile({ tool: "fleetjobs", flags, detection: out.profile.detection });
    let parsed;
    try {
      parsed = parseArgs({ args: flags.rest, options, allowPositionals: true, strict: true });
    } catch (error) {
      throw usageError(error instanceof Error ? error.message : String(error));
    }
    const { values, positionals } = parsed;
    if (values.help) {
      process.stdout.write(usage);
      return 0;
    }
    if (values.version) {
      process.stdout.write(`${version()}\n`);
      return 0;
    }
    if (values.light && name !== "run" && name !== "submit")
      throw usageError("--light is only for running or submitting a command.");
    for (const flag of ["log", "from", "to", "host"] as const) {
      if (values[flag] !== undefined && name !== "replay")
        throw usageError(`--${flag} is only for fleetjobs replay.`);
    }
    const refused = name === "run" || name === "submit" ? refusal(cmd, process.env) : undefined;
    if (refused !== undefined) {
      out.fail(new FailureError(failure("runtime", refused)));
      return 64;
    }
    const lane = values.light ? "light" : "heavy";
    const cwd = process.cwd();
    const missing =
      name === "run" || name === "submit" ? notFound(cmd, cwd, process.env) : undefined;
    if (missing !== undefined && !(await canOffload(cmd, cwd))) {
      out.fail(new FailureError(failure("runtime", missing)));
      return 127;
    }
    if ((name === "run" || name === "submit") && stdinIsNonemptyFile())
      // On stderr now: out keeps messages until out.end(), which a plain run never reaches.
      process.stderr.write(
        "fleetjobs: stdin is not passed to the job, so the command reads no input. Write the input to a file and pass its path, or run the command without fj.\n",
      );
    switch (name) {
      case undefined:
        if (out.profile.format === "json" || out.profile.format === "jsonl")
          throw usageError("fleetjobs needs a command.");
        process.stdout.write(usage);
        return 2;
      case "run":
        return await run(out, cmd, lane);
      case "submit": {
        if (cmd.length === 0) throw usageError("fleetjobs submit needs a command.");
        const { job } = await submitCommand(cmd, lane, false);
        process.stdout.write(`${job.id}\n`);
        return 0;
      }
      case "wait":
        return await follow(onlyId(positionals, "wait"), output);
      case "cancel": {
        const said = await cancelJob(onlyId(positionals, "cancel"));
        if (said !== undefined) process.stderr.write(`fleetjobs: ${said}\n`);
        return 0;
      }
      case "status":
        if (positionals.length > 0) throw usageError("fleetjobs status takes no arguments.");
        return showStatus(out, await listJobs());
      case "replay":
        if (positionals.length > 0) throw usageError("fleetjobs replay takes no arguments.");
        return replayCommand(out, values);
      case "night":
        return await night(out, positionals);
      default:
        throw new FailureError(
          failure("runtime", `fleetjobs ${name} is not implemented yet.`, {
            fix: "It arrives in a later release.",
          }),
        );
    }
  } catch (error) {
    return out.fail(error);
  }
}

/** `fleetjobs night [list|accept <id>|reject <id>|show <id>|run]`. */
async function night(out: Out, [sub = "list", ...ids]: string[]): Promise<number> {
  const dir = join(storeDir(), "night");
  if ((sub === "run" || sub === "list") && ids.length)
    throw usageError(`fleetjobs night ${sub} takes no job id.`);
  const needId = () => onlyId(ids, `night ${sub}`);
  try {
    switch (sub) {
      case "list": {
        const lines = await listNight(dir);
        out.write(
          lines.length === 0 ? "fleetjobs night: nothing queued\n" : `${lines.join("\n")}\n`,
        );
        break;
      }
      case "accept":
      case "reject":
        out.write(`fleetjobs night: ${await decideNight(dir, needId(), sub)}\n`);
        break;
      case "show":
        out.write(`${(await showNight(dir, needId())).join("\n")}\n`);
        break;
      case "run":
        out.info(
          `fleetjobs night: ran ${await runNight(dir, { env: process.env, warn: (message) => out.warn(message) })} job(s).`,
        );
        break;
      default:
        throw usageError(
          "usage: fleetjobs night [list | accept <id> | reject <id> | show <id> | run]",
        );
    }
  } catch (error) {
    if (error instanceof FailureError) throw error;
    throw usageError(error instanceof Error ? error.message : String(error));
  }
  return out.end({ summary: `night ${sub}` });
}

function onlyId(positionals: string[], command: string): string {
  if (command === "cancel" && positionals.length === 0)
    throw usageError("fleetjobs cancel takes one job id. Run fj status to list jobs.");
  if (positionals.length !== 1) throw usageError(`fleetjobs ${command} takes one job id.`);
  return positionals[0]!;
}

function stdinIsNonemptyFile(): boolean {
  try {
    const stdin = fstatSync(0);
    return stdin.isFile() && stdin.size > 0;
  } catch {
    // A caller can close stdin, and an unavailable descriptor must not block submission.
    return false;
  }
}

const output = {
  stdout: (chunk: Uint8Array) => process.stdout.write(chunk),
  stderr: (chunk: Uint8Array) => process.stderr.write(chunk),
};

async function submitCommand(cmd: string[], lane: Job["lane"], blocking: boolean) {
  const result = await submitJob(cmd, { lane, blocking });
  if (!result.followed && lane === "light" && result.job.lane === "heavy" && !isServer(cmd))
    process.stderr.write(
      `fleetjobs: FLEETJOBS_MAX=${process.env.FLEETJOBS_MAX} lets this job run for more than 20 minutes, so it waits in the heavy lane: the light lane is for quick commands.\n`,
    );
  return result;
}

async function run(out: Out, cmd: string[], lane: Job["lane"]): Promise<number> {
  const { job, followed } = await submitCommand(cmd, lane, true);
  if (followed)
    out.info(
      `The same command already runs or waits here as job ${job.id}; following its output instead of running it twice. Files changed after it started are not in its result.`,
    );
  // Ctrl-C cancels a job this call started. TERM and HUP keep Node's default, so the client
  // exits and the job runs on.
  else
    process.once("SIGINT", () => {
      void cancelJob(job.id).finally(() => process.exit(130));
    });
  const exit = await follow(job.id, output);
  if (followed) out.end({ summary: `job ${job.id} exited ${exit}` });
  return exit;
}

function showStatus(out: Out, jobs: Job[]): number {
  out.set({ schema: STATUS_SCHEMA, jobs });
  const now = Date.now() / 1000;
  const live = jobs.filter((job) => job.state !== "done");
  // The agent report drops trailing lines when it reaches its character limit, and the job a
  // caller has just submitted is the newest row: in a busy queue it was the first one hidden.
  const here = worktreeOf(process.cwd());
  const rows =
    out.profile.format === "agent" && !out.profile.full
      ? [
          ...live.filter((job) => job.worktree === here),
          ...live.filter((job) => job.worktree !== here),
          ...jobs.filter((job) => job.state === "done"),
        ]
      : jobs;
  const lines = rows.map((job) => {
    const since = job.endedAt ?? job.startedAt ?? job.requeuedAt ?? job.submittedAt;
    const state = job.state === "done" ? `exit ${job.exit}` : job.state;
    const against =
      job.state === "running" && job.max > 0 && job.commandStartedAt !== undefined
        ? `${duration(now - job.commandStartedAt)} of ${limitText(job.max)}`
        : duration(now - since);
    return `${job.id}  ${state.padEnd(9)} ${against.padStart(6)}  ${job.lane.padEnd(5)}  ${job.cwd}  ${job.argv.join(" ")}`;
  });
  out.write(lines.length === 0 ? "No jobs.\n" : `${lines.join("\n")}\n`);
  // A queue that does not move is a problem the summary has to name: a caller who reads
  // "no problems" starts a job with a shell timeout far shorter than its wait.
  // The agent report prints the rows and the summary but not a warning's text, so the summary
  // carries the numbers too.
  const slow: string[] = [];
  for (const lane of ["heavy", "light"] as const) {
    const queued = live.filter((job) => job.lane === lane && job.state === "queued");
    // A job back from a host has stood in this queue since then, not since it was submitted.
    const oldest = Math.max(0, ...queued.map((job) => now - (job.requeuedAt ?? job.submittedAt)));
    if (oldest < SLOW_LANE_SECONDS) continue;
    const running = live.filter((job) => job.lane === lane && job.state === "running").length;
    slow.push(`${lane} has ${queued.length} queued, the oldest for ${duration(oldest)}`);
    out.warn(
      `The ${lane} lane is slow: ${queued.length} queued, the oldest for ${duration(oldest)}, and ${running} running. A new ${lane} job may wait as long, so give your shell that much time or use fj submit and fj wait.`,
    );
  }
  return out.end({
    summary: `${live.length} live, ${jobs.length - live.length} done in the last 10 minutes${slow.length === 0 ? "" : `; slow: ${slow.join(", ")}`}`,
  });
}

function replayCommand(
  out: Out,
  values: ReturnType<typeof parseArgs<{ options: typeof options }>>["values"],
): number {
  for (const flag of ["from", "to"] as const) {
    const day = values[flag];
    if (day === undefined) continue;
    const date = new Date(day);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== day
    )
      throw usageError(`--${flag} needs a calendar date in YYYY-MM-DD format.`);
  }
  if (values.from !== undefined && values.to !== undefined && values.from > values.to)
    throw usageError("--from must be on or before --to.");
  const hosts = (values.host ?? []).map((spec) => {
    const match = /^([^:]+):(\d+)$/.exec(spec);
    if (!match) throw usageError(`--host takes name:slots, not "${spec}".`);
    return { name: match[1]!, slots: Number(match[2]) };
  });
  const files = values.log ?? defaultLogFiles();
  if (files.length === 0) throw usageError("No logs to replay.", "Pass one with --log <file>.");
  const report = replay(readLogs(files), {
    ...(values.from === undefined ? {} : { from: values.from }),
    ...(values.to === undefined ? {} : { to: values.to }),
    hosts,
  });
  out.set(report);
  out.write(replayText(report));
  return out.end({ summary: `in ${report.parsed.jobs} jobs` });
}

/** `--json` prints fleetjobs' own document, or readerly's failure document. */
const json: Renderer = {
  render: ({ failure: failed, result, schema }) => ({
    stdout: `${JSON.stringify(failed ? { schema, status: failed.status, error: failed.error } : result, null, 2)}\n`,
  }),
};
