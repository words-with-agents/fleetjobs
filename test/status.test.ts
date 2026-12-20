import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { listJobs } from "../src/jobs.ts";
import { JOB_SCHEMA, type Job } from "../src/schema.ts";
import { endJob, ensureStore, jobDir, loggedSince, self, setKey, writeJob } from "../src/store.ts";

let after: ((op: string, path: string) => Promise<void>) | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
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

async function running(): Promise<Job> {
  const job: Job = {
    schema: JOB_SCHEMA,
    id: "j1",
    key: "k1",
    cwd: dir,
    argv: ["true"],
    lane: "heavy",
    class: "normal",
    worktree: dir,
    max: 0,
    remote: "never",
    state: "running",
    submittedAt: Date.now() / 1000 - 1,
    owner: self(),
    attempts: [],
  };
  await fs.mkdir(jobDir(job.id));
  await writeJob(job);
  await setKey(job.key, job.id);
  return job;
}

describe("status while a job ends", () => {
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
