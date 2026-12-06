// Helpers for the live project: a real fleetjobs binary in a temporary store and config.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The binary under test: `FLEETJOBS_BIN`, or the packed `dist/cli.mjs`. */
export const bin =
  process.env.FLEETJOBS_BIN ?? join(dirname(fileURLToPath(import.meta.url)), "../../dist/cli.mjs");

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface Sandbox {
  dir: string;
  store: string;
  config: string;
  env: NodeJS.ProcessEnv;
  /** Runs fj to the end. */
  run(args: string[], options?: { cwd?: string }): Promise<Result>;
  /** Starts fj and returns it without waiting. */
  start(args: string[], options?: { cwd?: string }): ChildProcess;
  /** The jobs in this sandbox's store. */
  jobs(): { id: string; state: string; where?: string; exit?: number; argv: string[] }[];
  /** Cancels what still runs and removes the folder. */
  dispose(): void;
}

/** A temporary `FLEETJOBS_DIR` and config file; `config` is the JSON the config file holds. */
export function sandbox(config: object = {}): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "fleetjobs-live-"));
  const store = join(dir, "store");
  mkdirSync(store);
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(config));
  const env = { ...process.env, FLEETJOBS_DIR: store, FLEETJOBS_CONFIG: file };
  const start = (args: string[], options: { cwd?: string } = {}): ChildProcess =>
    spawn(bin, args, { env, cwd: options.cwd ?? dir, stdio: ["ignore", "pipe", "pipe"] });
  const box: Sandbox = {
    dir,
    store,
    config: file,
    env,
    start,
    run: (args, options) =>
      new Promise((resolve) => {
        const child = start(args, options);
        let stdout = "";
        let stderr = "";
        child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk));
        child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      }),
    jobs: () => {
      const result = spawnSync(bin, ["status", "--json"], { env, encoding: "utf8" });
      return (JSON.parse(result.stdout) as { jobs: ReturnType<Sandbox["jobs"]> }).jobs;
    },
    dispose: () => {
      for (const job of box.jobs())
        if (job.state === "running" || job.state === "queued")
          spawnSync(bin, ["cancel", job.id], { env });
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return box;
}

/** Polls until `check` returns something other than undefined. */
export async function until<T>(check: () => T | undefined, seconds = 20): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
