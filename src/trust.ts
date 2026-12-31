// The trust table: what each command did on hosts compared with this machine. A remote failure
// is only worth a local rerun when it looks like the mirror's fault, so most are not rerun.
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TrustEntry } from "./schema.ts";
import { readIfPresent, storeDir, withLock } from "./store.ts";

/** Share of remote passes that are rerun here to catch a host that passes what it should not. */
const SAMPLE_RATE = 0.02;
/**
 * How long a command that disagreed stays on this machine. A disagreement is usually a missing
 * tool or file on the host, which nobody fixes within hours.
 */
const LOCAL_ONLY_SECONDS = 24 * 3600;

const trustFile = (): string => join(storeDir(), "trust.json");

/**
 * The repository's root commit and the command's first three words: `pnpm test run`, not the file.
 * A leading `corepack` or `pnpm exec` is dropped, so one tool that disagrees keeps only itself here.
 */
export function trustKey(rootCommit: string, argv: readonly string[]): string {
  let command = argv[0] === "corepack" ? argv.slice(1) : argv;
  if (command[0] === "pnpm" && command[1] === "exec") command = command.slice(2);
  return `${rootCommit} ${command.slice(0, 3).join(" ")}`;
}

const commandKey = (argv: readonly string[]): string => JSON.stringify(argv);

export async function readTrust(): Promise<Record<string, TrustEntry>> {
  // No file until the first remote result.
  const text = await readIfPresent(trustFile());
  if (text === undefined) return {};
  const table: unknown = JSON.parse(text);
  if (typeof table !== "object" || table === null || Array.isArray(table))
    throw new Error(`${trustFile()} is not a trust table`);
  // SAFETY: only this module writes trust.json, always as a table of entries.
  return table as Record<string, TrustEntry>;
}

/** Whether this command stays on this machine at `now`, in seconds. */
export const localOnly = (
  entry: TrustEntry | undefined,
  argv: readonly string[],
  now: number,
): boolean =>
  Math.max(entry?.localOnlyUntil ?? 0, entry?.localOnlyCommands?.[commandKey(argv)] ?? 0) > now;

/**
 * The class of the local rerun a remote result needs, if any. Of 490 remote failures rerun here
 * before this table, 417 failed again, so a failure stands unless the output showed an
 * environment error or this command has disagreed before. A pass is sampled at random, only
 * while this machine is idle, so the sample costs nobody a slot.
 */
export function rerunClass(
  entry: TrustEntry | undefined,
  result: { exit: number; environment: boolean; roll: number; idle: boolean },
): "confirm" | "sample" | undefined {
  if (result.exit === 0) return result.roll < SAMPLE_RATE && result.idle ? "sample" : undefined;
  return result.environment || (entry?.disagreements ?? 0) > 0 ? "confirm" : undefined;
}

/** A stuck trust update must not hold the queue lock or delay the final record indefinitely. */
async function update(key: string, change: (entry: TrustEntry) => TrustEntry): Promise<void> {
  await withLock(
    async () => {
      const table = await readTrust();
      table[key] = change(table[key] ?? { remotePass: 0, remoteFail: 0, disagreements: 0 });
      const tmp = `${trustFile()}.${process.pid}`;
      await writeFile(tmp, `${JSON.stringify(table)}\n`);
      await rename(tmp, trustFile());
    },
    storeDir(),
    undefined,
    Date.now() + 1000,
    "trust",
  );
}

export const recordRemote = (key: string, exit: number): Promise<void> =>
  update(key, (e) =>
    exit === 0 ? { ...e, remotePass: e.remotePass + 1 } : { ...e, remoteFail: e.remoteFail + 1 },
  );

/**
 * Counts a disagreement between the remote and the local result. A failure on the host keeps only
 * that command here: `rerunClass` confirms the entry's later failures, so their results stay right.
 * Nothing confirms a wrong pass, so that keeps every command of the entry here. A host that lacked
 * what the command needs gave no result to compare, so the command stays here whatever it did
 * here: sending a failing test there again would only spend the time of another run.
 */
export async function recordConfirmation(
  key: string,
  argv: readonly string[],
  remote: { exit: number; environment: boolean },
  localExit: number,
  now: number,
): Promise<boolean> {
  const disagree = (remote.exit === 0) !== (localExit === 0);
  const staysHere = disagree || remote.environment;
  if (staysHere)
    await update(key, (e) => {
      const until = now + LOCAL_ONLY_SECONDS;
      const counted = disagree ? { ...e, disagreements: e.disagreements + 1 } : e;
      if (remote.exit === 0) return { ...counted, localOnlyUntil: until };
      const active = Object.entries(e.localOnlyCommands ?? {}).filter(([, end]) => end > now);
      return {
        ...counted,
        localOnlyCommands: { ...Object.fromEntries(active), [commandKey(argv)]: until },
      };
    });
  return staysHere;
}
