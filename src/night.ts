// The night queue: jobs killed for memory twice wait here for `fj night run` (a timer starts it
// at 02:30). Each is a folder `night/<id>/` with `entry.json` (its command, a few environment
// variables and its state) and `out`, the output of its run.
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { allHosts } from "whohosts/adapters";
import type { Job } from "./schema.ts";
import { alive, readIfPresent, self, withLock, type Owner } from "./store.ts";

interface NightEntry {
  id: string;
  cwd: string;
  argv: string[];
  lane: Job["lane"];
  env: Record<string, string>;
  /** When it was queued, as `YYYY-MM-DD HH:MM:SS`. */
  at: string;
  /** queued runs unless rejected; done carries its exit code; skipped, its reason. */
  state: "queued" | "accepted" | "rejected" | "running" | "done" | "skipped";
  exit?: number;
  why?: string;
  /** The night run a running entry belongs to. */
  owner?: Owner;
}

const KEEP_SECONDS = 14 * 24 * 3600;
/** What a night run needs from the caller's environment; FLEETJOBS_NIGHT_RUN is set again for the run. */
const KEPT_ENV =
  /^(PATH|LANG|LC_[A-Z]+|NODE_OPTIONS|NODE_ENV|CI|VITEST_MAX_WORKERS|COREPACK_[A-Z_]+|PNPM_HOME|FLEETJOBS_(?:CONFIG|DIR|MAX|LOCAL|REMOTE|SLICE|NO_SCOPE|OOM_WAIT|ABANDON))$/;
/** What names the app the caller ran under, so its slice and memory rules hold at night too. */
const HOST_ENV = new Set(
  allHosts.filter((host) => host.role === "wrapper").flatMap((host) => Object.values(host.env)),
);

// The CLI sits next to this module: cli.ts beside the source, cli.mjs in dist.
const here = fileURLToPath(import.meta.url);
const cli = join(dirname(here), `cli${extname(here)}`);

const entryFile = (dir: string, id: string): string => join(dir, id, "entry.json");
const what = (entry: NightEntry): string => `${entry.at} ${entry.cwd}: ${entry.argv.join(" ")}`;

function stamp(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function isEntry(value: unknown): value is NightEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "state" in value &&
    typeof value.state === "string" &&
    "cwd" in value &&
    typeof value.cwd === "string" &&
    "at" in value &&
    typeof value.at === "string" &&
    "lane" in value &&
    (value.lane === "light" || value.lane === "heavy") &&
    "env" in value &&
    typeof value.env === "object" &&
    value.env !== null &&
    !Array.isArray(value.env) &&
    Object.entries(value.env).every(
      ([key, v]) => !key.includes("\0") && typeof v === "string" && !v.includes("\0"),
    ) &&
    "argv" in value &&
    Array.isArray(value.argv) &&
    value.argv.length > 0 &&
    value.argv.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0"))
  );
}

async function findEntry(dir: string, id: string): Promise<NightEntry | undefined> {
  let text = await readIfPresent(entryFile(dir, id));
  let savedExit: string | undefined;
  if (text === undefined) {
    const files = await readdir(join(dir, id)).catch(() => []);
    const saved = files.find((name) => /^done-\d+\.json$/.test(name));
    if (!saved) return;
    savedExit = saved.slice(5, -5);
    text = await readIfPresent(join(dir, id, saved));
    if (text === undefined) return;
  }
  const value: unknown = JSON.parse(text);
  if (!isEntry(value) || value.id !== id)
    throw new Error(`Night job ${id} has a damaged entry.json.`);
  if (savedExit !== undefined)
    return { ...value, state: "done", owner: undefined, exit: Number(savedExit) };
  // A night run that was killed left it unfinished, so the next one takes it.
  if (value.state === "running" && value.owner && !alive(value.owner))
    return { ...value, state: "queued", owner: undefined };
  return value;
}

async function readEntry(dir: string, id: string): Promise<NightEntry> {
  const entry = await findEntry(dir, id);
  if (!entry) throw new Error(`No night job ${id}; fj night list shows them.`);
  return entry;
}

async function writeEntry(dir: string, entry: NightEntry): Promise<void> {
  const file = entryFile(dir, entry.id);
  const tmp = `${file}.${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(entry)}\n`);
  await rename(tmp, file);
}

/** Queues `job` for tonight and returns its id. */
export async function addNight(dir: string, job: Job, env: NodeJS.ProcessEnv): Promise<string> {
  const now = new Date();
  const id = `${stamp(now).slice(5, 10).replace("-", "")}-${stamp(now).slice(11).replaceAll(":", "")}-${process.pid}`;
  await mkdir(join(dir, id), { recursive: true });
  const kept = Object.entries(env).filter(
    (pair): pair is [string, string] =>
      (KEPT_ENV.test(pair[0]) || HOST_ENV.has(pair[0])) && pair[1] !== undefined,
  );
  await writeEntry(dir, {
    id,
    cwd: job.cwd,
    argv: job.argv,
    lane: job.lane,
    env: Object.fromEntries(kept),
    at: stamp(now),
    state: "queued",
  });
  return id;
}

async function entryIds(dir: string): Promise<string[]> {
  // No night folder yet: nothing was queued.
  const ids = await readdir(dir).catch(() => []);
  return ids.toSorted((a, b) => a.localeCompare(b));
}

/** One line per queued job: id, state, when, command. */
export async function listNight(dir: string): Promise<string[]> {
  const lines = await Promise.all(
    (await entryIds(dir)).map(async (id) => {
      try {
        const e = await findEntry(dir, id);
        return e && `${e.id}  ${e.state.padEnd(10)} ${what(e)}`;
      } catch {
        // One damaged entry must not hide the others.
        return `${id}  damaged`;
      }
    }),
  );
  return lines.filter((line) => line !== undefined);
}

/** Accepting or rejecting a job that already ran, or runs now, changes nothing. */
export async function decideNight(
  dir: string,
  id: string,
  decision: "accept" | "reject",
): Promise<string> {
  await mkdir(dirname(dir), { recursive: true });
  return withLock(async () => {
    const entry = await readEntry(dir, id);
    if (!["queued", "accepted", "rejected"].includes(entry.state))
      throw new Error(`Night job ${id} is ${entry.state} already.`);
    await writeEntry(dir, { ...entry, state: decision === "accept" ? "accepted" : "rejected" });
    return `${id} ${decision}ed: ${entry.cwd}: ${entry.argv.join(" ")}`;
  }, dirname(dir));
}

async function lastLines(path: string, count: number): Promise<string[]> {
  const file = await open(path).catch(() => undefined); // not run yet
  if (!file) return [];
  try {
    let end = (await file.stat()).size;
    const chunks: Buffer[] = [];
    while (end > 0 && count > 0) {
      const length = Math.min(end, 16 * 1024);
      end -= length;
      const buffer = Buffer.allocUnsafe(length);
      let bytesRead = 0;
      while (bytesRead < length) {
        const result = await file.read(buffer, bytesRead, length - bytesRead, end + bytesRead);
        if (!result.bytesRead) break;
        bytesRead += result.bytesRead;
      }
      if (!bytesRead) continue;
      const stop = !chunks.length && buffer[bytesRead - 1] === 10 ? bytesRead - 1 : bytesRead;
      let start = stop;
      while (start > 0) {
        if (buffer[start - 1] === 10 && --count === 0) break;
        start--;
      }
      chunks.push(buffer.subarray(start, stop));
    }
    // A block boundary can fall in the middle of a UTF-8 character.
    return chunks.length ? Buffer.concat(chunks.reverse()).toString("utf8").split("\n") : [];
  } finally {
    await file.close();
  }
}

/** The job's state line and the last 60 lines of its output. */
export async function showNight(dir: string, id: string): Promise<string[]> {
  const entry = await readEntry(dir, id);
  const lines = await lastLines(join(dir, id, "out"), 60).catch(() => {
    // The saved result still matters when output cannot be read.
    return [];
  });
  return [
    `${what(entry)} [${entry.state}${entry.exit === undefined ? "" : ` ${entry.exit}`}]`,
    ...lines,
  ];
}

/**
 * Runs the queued and accepted jobs one after another, each as a `fleetjobs` of its own with
 * FLEETJOBS_NIGHT_RUN set so that a job killed again is not queued again, and forgets the ones older
 * than 14 days. Returns how many ran.
 */
export async function runNight(
  dir: string,
  base: { env: NodeJS.ProcessEnv; cli?: string[]; warn?: (message: string) => void },
): Promise<number> {
  let ran = 0;
  for (const id of await entryIds(dir)) {
    const warn = (error: unknown): void => base.warn?.(`night job ${id}: ${String(error)}`);
    // A decision or another runner can get here while the previous job runs.
    const entry = await withLock(async () => {
      try {
        const current = await findEntry(dir, id);
        if (!current) return;
        if (current.state !== "queued" && current.state !== "accepted") {
          const path = join(dir, id);
          if (Date.now() - (await stat(path)).mtimeMs > KEEP_SECONDS * 1000)
            await rm(path, { recursive: true });
          return;
        }
        await writeEntry(dir, { ...current, state: "running", owner: self() });
        return current;
      } catch (error) {
        // Leave an unclaimed job for the next run and let the others start.
        warn(error);
        return;
      }
    }, dirname(dir));
    if (!entry) continue;
    const stat_ = await stat(entry.cwd).catch(() => undefined);
    if (!stat_?.isDirectory()) {
      await writeEntry(dir, { ...entry, state: "skipped", why: `${entry.cwd} is gone` }).catch(
        warn,
      );
      continue;
    }
    let out: number | undefined;
    const argv = entry.lane === "light" ? ["--light", ...entry.argv] : entry.argv;
    const [command, ...args] = [...(base.cli ?? [process.execPath, cli]), ...argv];
    let exit: number;
    try {
      // A surviving child may still have the previous attempt's output open.
      const output = join(dir, entry.id, "out");
      await rm(output, { force: true });
      out = openSync(output, "wx");
      exit = await new Promise<number>((resolve) => {
        const child = spawn(command!, args, {
          cwd: entry.cwd,
          env: {
            HOME: base.env.HOME,
            USER: base.env.USER,
            XDG_RUNTIME_DIR: base.env.XDG_RUNTIME_DIR,
            ...entry.env,
            FLEETJOBS_NIGHT_RUN: "1",
          },
          stdio: ["ignore", out, out],
        });
        child.on("error", () => resolve(127));
        child.on("close", (code) => resolve(code ?? 143));
      });
    } catch {
      // Opening the output or spawning the command can fail before there is a child.
      exit = 127;
    } finally {
      if (out !== undefined) {
        try {
          closeSync(out);
        } catch {
          // A delayed output error must not cause another run of the command.
          base.warn?.(`night job ${id} could not close its output`);
        }
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await writeEntry(dir, { ...entry, state: "done", exit });
        break;
      } catch {
        // Retry only the record. A full disk may still allow renaming the running record.
        if (attempt < 2) {
          await sleep(50);
          continue;
        }
        try {
          await rename(entryFile(dir, id), join(dir, id, `done-${exit}.json`));
        } catch (error) {
          base.warn?.(`night job ${id} exited ${exit} but may run again: ${String(error)}`);
        }
        break;
      }
    }
    ran++;
  }
  return ran;
}
