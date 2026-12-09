import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { settle } from "./settle.ts";
import { cancel, status, submit, wait } from "../src/index.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-"));
  process.env.FLEETJOBS_DIR = join(dir, "store");
});

afterEach(async () => {
  const live = (await status()).filter((job) => job.state !== "done");
  await Promise.all(live.map((job) => cancel(job.id)));
  delete process.env.FLEETJOBS_DIR;
  await settle(join(dir, "store"));
  await rm(dir, { recursive: true, force: true });
});

function fj(args: string[]): {
  child: ChildProcess;
  done: Promise<{ code: number; stdout: string; stderr: string }>;
} {
  const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env: process.env });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk));
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code, signal) =>
      resolve({ code: code ?? (signal === "SIGTERM" ? 143 : -1), stdout, stderr }),
    ),
  );
  return { child, done };
}

async function jobIds(): Promise<string[]> {
  return readdir(join(dir, "store", "jobs")).catch(() => []);
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await check()); i++) await sleep(50);
}

it("runs a command and returns its exit code, stdout and stderr apart", async () => {
  const { code, stdout, stderr } = await fj(["sh", "-c", "echo out; echo err >&2; exit 3"]).done;
  expect({ code, stdout, stderr }).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
});

it("returns the exit code to wait after the submitting client was killed with TERM", async () => {
  const client = fj(["sh", "-c", "sleep 1; exit 7"]);
  await until(async () => (await status()).length === 1);
  client.child.kill("SIGTERM");
  expect((await client.done).code).toBe(143);
  const [id] = await jobIds();
  const [job] = await status();
  expect(job?.state).not.toBe("done");
  expect(await wait(id!)).toBe(7);
});

it("makes one record for two equal concurrent calls", async () => {
  const [a, b] = await Promise.all([
    fj(["submit", "sleep", "2"]).done,
    fj(["submit", "sleep", "2"]).done,
  ]);
  expect(a.code).toBe(0);
  expect(a.stdout).toBe(b.stdout);
  expect(await jobIds()).toEqual([a.stdout.trim()]);
  expect(await submit(["sleep", "2"], { cwd: dir })).toBe(a.stdout.trim());
});

it("returns from submit in under a second", async () => {
  const started = performance.now();
  const { code, stdout } = await fj(["submit", "sleep", "5"]).done;
  expect(code).toBe(0);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(stdout).toMatch(/^[0-9a-f]{10}\n$/);
});

it("cancels the job when the client gets Ctrl-C", async () => {
  const client = fj(["sh", "-c", "sleep 30"]);
  await until(async () => (await status()).some((job) => job.state === "running"));
  client.child.kill("SIGINT");
  expect((await client.done).code).toBe(130);
  const [id] = await jobIds();
  expect(await wait(id!)).toBe(130);
});

it("says how long a queued job waited, and how much of its limit a job that timed out used", async () => {
  const home = join(dir, "home");
  const config = join(home, ".config/fleetjobs/config.json");
  await mkdir(join(home, ".config/fleetjobs"), { recursive: true });
  await writeFile(config, JSON.stringify({ local: { heavy: 0, idle: 0 } }));
  Object.assign(process.env, { HOME: home, FLEETJOBS_NO_SCOPE: "1", FLEETJOBS_MAX: "2" });
  try {
    const client = fj(["sh", "-c", "sleep 30"]);
    await sleep(1200);
    await writeFile(config, JSON.stringify({ local: { heavy: 2 } }));
    const { code, stderr } = await client.done;
    expect(code).toBe(124);
    expect(stderr).toMatch(/started after [1-9]s in queue, limit 2s/);
    expect(stderr).toMatch(/done in \ds of 2s \(\d+%\)/);
  } finally {
    delete process.env.FLEETJOBS_NO_SCOPE;
    delete process.env.FLEETJOBS_MAX;
  }
}, 20_000);
