import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { testJob } from "./job.ts";
import { listJobs } from "../src/jobs.ts";
import type { Job } from "../src/schema.ts";
import { endJob, ensureStore, jobDir, loggedSince, self, setKey, writeJob } from "../src/store.ts";

let after: ((op: string, path: string) => Promise<void>) | undefined;

vi.mock("node:fs", { spy: true });
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    async readFile(path: string, encoding: "utf8") {
      const value = await real.readFile(path, encoding);
      await after?.("readFile", path);
      return value;
    },
    async unlink(path: string) {
      await real.unlink(path);
      await after?.("unlink", path);
    },
    async rename(from: string, to: string) {
      await real.rename(from, to);
      await after?.("rename", to);
    },
    async appendFile(path: string, data: string) {
      await real.appendFile(path, data);
      await after?.("appendFile", path);
    },
  };
});

let dir: string;
const lock = (): string => join(dir, "queue.lock");

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "fleetjobs-status-"));
  process.env.FLEETJOBS_DIR = dir;
  await ensureStore();
});

afterEach(async () => {
  after = undefined;
  delete process.env.FLEETJOBS_DIR;
  await fs.rm(dir, { recursive: true, force: true });
});

async function running(n = 1): Promise<Job> {
  const job: Job = {
    ...testJob(dir),
    id: `j${n}`,
    key: `k${n}`,
    remote: "never",
    state: "running",
    submittedAt: Date.now() / 1000 - 1,
    owner: self(),
  };
  await fs.mkdir(jobDir(job.id));
  await writeJob(job);
  await setKey(job.key, job.id);
  return job;
}

it("shows the caller's own jobs before a busy queue can hide them", async () => {
  const mine = await fs.mkdtemp(join(tmpdir(), "fleetjobs-mine-"));
  await fs.mkdir(join(mine, ".git"));
  const first = await running();
  for (let n = 2; n <= 40; n++) {
    const job = { ...first, id: `j${n}`, key: `k${n}`, submittedAt: first.submittedAt + n };
    // The caller's job is the newest one, as it is right after a submit.
    if (n === 40) Object.assign(job, { cwd: mine, worktree: mine, state: "queued" });
    await fs.mkdir(jobDir(job.id));
    await writeJob(job);
    await setKey(job.key, job.id);
  }
  const status = (cwd: string, ...args: string[]) =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../src/cli.ts"), "status", "--format", "agent", ...args],
      { encoding: "utf8", cwd },
    );
  const elsewhere = status(tmpdir(), "--max-chars", "1000");
  expect(elsewhere).toMatch(/hidden: \d+ lines\. rerun: .*--full/);
  expect(elsewhere).not.toContain("j40  queued");
  expect(status(mine, "--max-chars", "1000")).toMatch(/^[^\n]*\nj40  queued/);
  expect(status(mine, "--full")).toMatch(/j39 .*\nj40  queued/);
  await fs.rm(mine, { recursive: true, force: true });
});

it("shows live jobs before finished jobs can fill the agent report", async () => {
  const job = await running();
  const finished = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({
      ...job,
      id: `done${i}`,
      submittedAt: job.submittedAt - 30 + i,
      state: "done",
      endedAt: job.submittedAt,
      exit: 0,
    }),
  );
  await fs.writeFile(join(dir, "log/jobs.jsonl"), finished.join("\n"));
  const status = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, "../src/cli.ts"), "status", ...args],
      {
        encoding: "utf8",
      },
    );
  const report = status("--format", "agent", "--max-chars", "400");
  expect(report).toContain("hidden:");
  expect(report).toContain("j1  running");
  expect(status("--format", "text")).toMatch(/done0 .*j1  running/s);
  expect(status("--format", "agent", "--full")).toMatch(/done0 .*j1  running/s);
  expect(JSON.parse(status("--json"))).toEqual({
    schema: "fleetjobs/status@1",
    jobs: await listJobs(),
  });
});

it("exits quietly when the reader of a long status closes early", async () => {
  const job = await running();
  const done = { ...job, state: "done", endedAt: job.submittedAt, exit: 0 };
  // Far more than a pipe holds, so the reader is gone while most of the document is unwritten.
  const finished = Array.from({ length: 400 }, (_, i) =>
    JSON.stringify({ ...done, id: `done${i}`, argv: ["echo", "x".repeat(4096)] }),
  );
  await fs.writeFile(join(dir, "log/jobs.jsonl"), finished.join("\n"));
  const cli = join(import.meta.dirname, "../src/cli.ts");
  const pipe = '"$0" "$1" status --json | head -c 400; echo "${PIPESTATUS[0]}" >&2';
  const ran = spawnSync("bash", ["-c", pipe, process.execPath, cli], { encoding: "utf8" });
  expect(ran.stdout).toHaveLength(400);
  expect(ran.stderr).toBe("141\n");
});

it("reports a lane whose oldest queued job has waited 15 minutes, not no problems", async () => {
  const status = (format: string): string => {
    const cli = join(import.meta.dirname, "../src/cli.ts");
    const ran = spawnSync(process.execPath, [cli, "status", "--format", format], {
      encoding: "utf8",
    });
    return ran.stdout + ran.stderr;
  };
  const job = await running();
  expect(status("agent")).toContain("no problems");
  for (const [n, minutes] of [
    [2, 82],
    [3, 20],
  ] as const) {
    const waiting = { ...job, id: `j${n}`, key: `k${n}`, state: "queued" as const };
    await fs.mkdir(jobDir(waiting.id));
    await writeJob({ ...waiting, submittedAt: Date.now() / 1000 - minutes * 60 });
    await setKey(waiting.key, waiting.id);
  }
  // Back from three hours on a host a minute ago: only that minute is time in this queue.
  const back = { ...job, id: "j4", key: "k4", state: "queued" as const };
  await fs.mkdir(jobDir(back.id));
  const at = Date.now() / 1000;
  await writeJob({ ...back, submittedAt: at - 3 * 3600, requeuedAt: at - 60 });
  await setKey(back.key, back.id);
  // The agent report leaves a warning's text out, so its first line has to carry the numbers.
  const [verdict] = status("agent").split("\n");
  expect(verdict).not.toContain("no problems");
  expect(verdict).toMatch(/; slow: heavy has 3 queued, the oldest for 82m\d\ds\.$/);
  expect(status("text")).toMatch(
    /The heavy lane is slow: 3 queued, the oldest for 82m\d\ds, and 1 running\. A new heavy job may wait as long/,
  );
});

describe("status with a stale queue lock", () => {
  it.each([
    ["lock", 1],
    ["lock", 2],
    ["marker", 1],
  ] as const)("reports a failed %s read on attempt %i", async (file, attempt) => {
    const marker = `${lock()}.clearing-4194305-1`;
    await fs.writeFile(lock(), "4194305 1");
    if (file === "marker") await fs.writeFile(marker, "4194306 1");
    let reads = 0;
    after = async (op, path) => {
      if (op === "readFile" && path === (file === "lock" ? lock() : marker) && ++reads === attempt)
        throw Object.assign(new Error("lock read failed"), { code: "EIO" });
    };
    await expect(listJobs()).rejects.toThrow("lock read failed");
    expect(await fs.readFile(lock(), "utf8")).toBe("4194305 1");
    expect(await listJobs()).toEqual([]);
  });
});

describe("status while a job ends", () => {
  it.each(["current", "rolled"])("reports a failed read of the %s log", async (kind) => {
    const now = Date.now() / 1000;
    await endJob({ ...(await running()), state: "done", endedAt: now, exit: 0 });
    const log = join(dir, "log/jobs.jsonl");
    const file = kind === "current" ? log : `${log}.${Math.floor(now)}-1`;
    if (kind === "rolled") await fs.rename(log, file);
    after = async (op, path) => {
      if (op === "readFile" && path === file)
        throw Object.assign(new Error("log read failed"), { code: "EIO" });
    };
    await expect(listJobs()).rejects.toThrow("log read failed");
    after = undefined;
    expect((await listJobs()).map((job) => job.id)).toEqual(["j1"]);
  });

  it("removes stale keys without losing live jobs on either side", async () => {
    const first = await running();
    const last = await running(99);
    for (let n = 2; n < 20; n++) await setKey(`k${n}`, `missing${n}`);
    expect(await listJobs()).toEqual([first, last]);
    expect((await fs.readdir(join(dir, "keys"))).sort()).toEqual([first.key, last.key]);
  });

  it("keeps a live job's key after a read error", async () => {
    const job = await running();
    after = async (op, path) => {
      if (op === "readFile" && path === join(dir, "keys", job.key))
        throw Object.assign(new Error("key read failed"), { code: "EIO" });
    };
    await expect(listJobs()).rejects.toThrow("key read failed");
    after = undefined;
    expect(await listJobs()).toEqual([job]);
  });

  it("keeps a job when reading its owner's process fails", async () => {
    const job = await running();
    after = async (op, path) => {
      if (op === "readFile" && path === join(jobDir(job.id), "job.json"))
        vi.mocked(readFileSync).mockImplementationOnce(() => {
          throw Object.assign(new Error("process read failed"), { code: "EMFILE" });
        });
    };
    await expect(listJobs()).rejects.toThrow("process read failed");
    after = undefined;
    expect(await listJobs()).toEqual([job]);
  });

  it("lists the job once when it ends right after the live jobs are read", async () => {
    const job = await running();
    let ended = false;
    after = async (op, path) => {
      if (op !== "unlink" || path !== lock() || ended) return;
      ended = true;
      await endJob({ ...job, state: "done", endedAt: Date.now() / 1000, exit: 0 });
    };
    const first = await listJobs();
    expect(ended).toBe(true);
    expect(first.map((j) => j.state)).toEqual(["running"]);
    expect((await listJobs()).map((j) => j.state)).toEqual(["done"]);
  });

  it("keeps recent jobs across log rotations and filters older records in the same file", async () => {
    const job = await running();
    const now = Date.now() / 1000;
    const log = join(dir, "log/jobs.jsonl");
    const line = (id: string, age: number) =>
      JSON.stringify({
        ...job,
        id,
        state: "done",
        submittedAt: now - age - 1,
        endedAt: now - age,
        exit: 0,
      });
    await fs.writeFile(
      `${log}.${Math.floor(now - 30)}-1`,
      [line("old", 700), line("first", 60)].join("\n"),
    );
    await fs.writeFile(`${log}.${Math.floor(now)}-2`, line("second", 20));
    await fs.writeFile(`${log}.bak`, line("backup", 5));
    await endJob({ ...job, state: "done", endedAt: now, exit: 0 });

    expect((await listJobs()).map((j) => j.id)).toEqual(["first", "second", job.id]);
    expect((await loggedSince(0)).map((j) => j.id)).toEqual([job.id]);
  });

  it("publishes the final record, the key's removal and the log line while it holds the lock", async () => {
    const job = await running();
    const held: Record<string, boolean> = {};
    after = async (op, path) => {
      if (op === "readFile") return;
      if (
        path.startsWith(join(dir, "jobs")) ||
        path.startsWith(join(dir, "keys")) ||
        op === "appendFile"
      )
        held[`${op} ${path.slice(dir.length + 1)}`] = existsSync(lock());
    };
    await endJob({ ...job, state: "done", endedAt: Date.now() / 1000, exit: 0 });
    expect(held).toEqual({
      "rename jobs/j1/job.json": true,
      "unlink keys/k1": true,
      "appendFile log/jobs.jsonl": true,
    });
  });
});
