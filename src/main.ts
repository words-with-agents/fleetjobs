// The command line behind `src/cli.ts`, loaded only when the run needs more than `--version`.
import { fstatSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createOut, failure, FailureError, readerFlags, type Out, type Renderer } from "readerly";
import { duration, limitText, notFound, refusal } from "./local.ts";
import { cancelJob, canOffload, follow, listJobs, submitJob } from "./jobs.ts";
import { defaultLogFiles, readLogs } from "./log.ts";
import { REPLAY_SCHEMA, replay, replayText } from "./replay.ts";
import { decideNight, listNight, runNight, showNight } from "./night.ts";
import type { Job } from "./schema.ts";
import { storeDir } from "./store.ts";
import { version } from "./version.ts";

const usage = `fleetjobs: runs your agents' builds and tests on whichever machine finishes them first.

Usage:
  fj [--light] <cmd>            run a command, wait for it, return its exit code
  fj submit [--light] <cmd>     queue a command and print its job id
  fj wait <id>                  wait for a job and return its exit code
  fj cancel <id>                stop a job
  fj status [--json]            list queued, running and recent jobs
  fj night [list|accept|reject|show|run]  manage the night queue
  fj replay [--log <file>] [--host <h:n>] [--json]  run the scheduler over the job log

A job outlives the fleetjobs that started it: Ctrl-C cancels it, a killed fleetjobs leaves it
running, and fj wait <id> picks it up again. Stdin is not passed to the job; piped input gets a warning.

Options:
  --light          use the light lane
  --log <file>     with replay, a job log to read; repeatable (default: the store's log/jobs.jsonl*)
  --from <day>     with replay, the first day to replay, YYYY-MM-DD
  --to <day>       with replay, the last day to replay, YYYY-MM-DD
  --host <h:n>     with replay, a host with n slots the scheduler may use; repeatable
  --json           print the document as JSON
  --version        print the version
`;

const options = {
  light: { type: "boolean" },
  log: { type: "string", multiple: true },
  from: { type: "string" },
  to: { type: "string" },
  host: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
} as const;

/** Commands whose arguments are fleetjobs' own; any other first word starts a command to run. */
const commands = ["submit", "wait", "cancel", "status", "night", "replay"];

const STATUS_SCHEMA = "fleetjobs/status@1";

function usageError(message: string, fix = "Run fleetjobs --help for the options."): FailureError {
  return new FailureError(failure("usage", message, { fix }));
}

/** Splits before the first word that is not a flag, so the command's own flags stay its own. */
function splitAtCommand(args: readonly string[]): [string[], string[]] {
  const at = args.findIndex((arg) => !arg.startsWith("-"));
  return at === -1 ? [[...args], []] : [args.slice(0, at), args.slice(at)];
}

/** Runs one invocation and returns its exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const [lead, rest] = splitAtCommand(argv);
  const word = rest[0];
  const name = word === undefined ? undefined : commands.includes(word) ? word : "run";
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
    argv,
    renderers: { json },
    // run, submit and wait print the job's output or id on stdout; fleetjobs' own lines go to stderr.
    stderrOnly: name !== "status" && name !== "replay" && name !== "night",
  });
  try {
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
    const refused = name === "run" || name === "submit" ? refusal(cmd, process.env) : undefined;
    if (refused !== undefined) {
      out.error(refused);
      out.end();
      return 64;
    }
    const lane = values.light ? "light" : "heavy";
    const cwd = process.cwd();
    const missing =
      name === "run" || name === "submit" ? notFound(cmd, cwd, process.env) : undefined;
    if (missing !== undefined && !(await canOffload(cmd, cwd, lane))) {
      out.error(missing);
      out.end();
      return 127;
    }
    if ((name === "run" || name === "submit") && (await stdinHasInput()))
      // On stderr now: out keeps messages until out.end(), which a plain run never reaches.
      process.stderr.write(
        "fleetjobs: stdin is not passed to the job, so the command reads no input. Write the input to a file and pass its path, or run the command without fj.\n",
      );
    switch (name) {
      case undefined:
        process.stdout.write(usage);
        return 2;
      case "run":
        return await run(out, cmd, lane);
      case "submit": {
        if (cmd.length === 0) throw usageError("fleetjobs submit needs a command.");
        const { job } = await submitJob(cmd, { lane });
        process.stdout.write(`${job.id}\n`);
        return 0;
      }
      case "wait":
        return await follow(onlyId(positionals, "wait"), output);
      case "cancel":
        await cancelJob(onlyId(positionals, "cancel"));
        return 0;
      case "status":
        return showStatus(out, await listJobs());
      case "replay":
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
async function night(out: Out, [sub = "list", id]: string[]): Promise<number> {
  const dir = join(storeDir(), "night");
  const needId = (): string => {
    if (id === undefined) throw usageError(`fleetjobs night ${sub} takes a job id.`);
    return id;
  };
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
        out.info(`fleetjobs night: ran ${await runNight(dir, { env: process.env })} job(s).`);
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
  if (positionals.length !== 1) throw usageError(`fleetjobs ${command} takes one job id.`);
  return positionals[0]!;
}

/** Whether stdin holds input the caller meant for the command, which the job never reads. */
async function stdinHasInput(): Promise<boolean> {
  const stdin = fstatSync(0);
  if (stdin.isFile()) return stdin.size > 0;
  if (!stdin.isFIFO() && !stdin.isSocket()) return false;
  // Some harnesses hold an idle pipe open on every command, so only data that arrives counts.
  const found = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 100);
    process.stdin.once("data", () => resolve(true)).once("end", () => resolve(false));
    process.stdin.once("close", () => clearTimeout(timer));
  });
  process.stdin.destroy();
  return found;
}

const output = {
  stdout: (chunk: Uint8Array) => process.stdout.write(chunk),
  stderr: (chunk: Uint8Array) => process.stderr.write(chunk),
};

async function run(out: Out, cmd: string[], lane: Job["lane"]): Promise<number> {
  const { job, followed } = await submitJob(cmd, { lane, blocking: true });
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
  const lines = jobs.map((job) => {
    const since = job.endedAt ?? job.startedAt ?? job.submittedAt;
    const state = job.state === "done" ? `exit ${job.exit}` : job.state;
    const against =
      job.state === "running" && job.max > 0 && job.commandStartedAt !== undefined
        ? `${duration(now - job.commandStartedAt)} of ${limitText(job.max)}`
        : duration(now - since);
    return `${job.id}  ${state.padEnd(9)} ${against.padStart(6)}  ${job.lane.padEnd(5)}  ${job.cwd}  ${job.argv.join(" ")}`;
  });
  out.write(lines.length === 0 ? "No jobs.\n" : `${lines.join("\n")}\n`);
  const live = jobs.filter((job) => job.state !== "done").length;
  return out.end({ summary: `${live} live, ${jobs.length - live} done in the last 10 minutes` });
}

function replayCommand(
  out: Out,
  values: ReturnType<typeof parseArgs<{ options: typeof options }>>["values"],
): number {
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
