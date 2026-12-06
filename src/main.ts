// The command line behind `src/cli.ts`, loaded only when the run needs more than `--version`.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createOut, failure, FailureError, readerFlags } from "readerly";

const usage = `fleetjobs: runs your agents' builds and tests on whichever machine finishes them first.

Usage:
  heavy [--light] <cmd>      run a command, wait for it, return its exit code
  heavy submit [--light] <cmd>   queue a command and print its job id
  heavy wait <id>            wait for a job and return its exit code
  heavy cancel <id>          stop a job
  heavy status [--json]      list queued, running and recent jobs
  heavy night [list|accept|reject|show|run]   manage the night queue
  heavy replay [--log <file>] [--policy <name>] [--json]   run the scheduler over a log

Options:
  --light          use the light lane
  --log <file>     with replay, the log to read
  --policy <name>  with replay, bash or default
  --json           print the document as JSON
  --version        print the version
`;

const options = {
  light: { type: "boolean" },
  log: { type: "string" },
  policy: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const commands = ["submit", "wait", "cancel", "status", "night", "replay"];

function usageError(message: string, fix = "Run heavy --help for the options."): FailureError {
  return new FailureError(failure("usage", message, { fix }));
}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

/** Runs one invocation and returns its exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const { rest } = readerFlags(argv);
  let parsed: ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>;
  try {
    // A command's own flags follow the command, so parsing stops at the first positional.
    parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
  } catch (error) {
    return failed(argv, undefined, error);
  }
  const [command] = parsed.positionals;
  if (parsed.values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if (command === undefined) {
    process.stdout.write(usage);
    return 2;
  }
  const name = commands.includes(command) ? command : "run";
  return failed(
    argv,
    name,
    new FailureError(
      failure("not-implemented", `heavy ${name} is not implemented yet.`, {
        fix: "This is the scaffold; the commands arrive in later releases.",
      }),
    ),
  );
}

function failed(argv: readonly string[], command: string | undefined, error: unknown): number {
  const out = createOut<object>({
    tool: "fleetjobs",
    ...(command === undefined ? {} : { command }),
    version: version(),
    schema: "fleetjobs/result@1",
    argv,
  });
  return out.fail(
    error instanceof FailureError
      ? error
      : usageError(error instanceof Error ? error.message : String(error)),
  );
}
