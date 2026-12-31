import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { testJob } from "./job.ts";
import { follow } from "../src/jobs.ts";
import { ensureStore, jobDir, writeJob } from "../src/store.ts";
import { watchDir } from "../src/watch.ts";

vi.mock("../src/watch.ts");

let dir: string;
const close = vi.fn();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-follow-"));
  process.env.FLEETJOBS_DIR = join(dir, "store");
  await ensureStore();
  close.mockClear();
  vi.mocked(watchDir)
    .mockReset()
    .mockReturnValue({ next: async () => {}, close });
});

afterEach(async () => {
  delete process.env.FLEETJOBS_DIR;
  await rm(dir, { recursive: true, force: true });
});

async function record(done: boolean): Promise<void> {
  await mkdir(jobDir("j1"), { recursive: true });
  await writeJob(testJob(dir, done ? { endedAt: 1, exit: 3 } : undefined));
}

it("watches the job's folder while it follows, and closes the watcher when the job is done", async () => {
  await record(true);
  expect(await follow("j1")).toBe(3);
  expect(watchDir).toHaveBeenCalledExactlyOnceWith(jobDir("j1"), 50);
  expect(close).toHaveBeenCalledOnce();
});

it("returns the saved exit when the waiter cannot be removed", async () => {
  await record(true);
  close.mockImplementationOnce(() => {
    const dir = join(jobDir("j1"), "waiters");
    const file = join(dir, readdirSync(dir)[0]!);
    unlinkSync(file);
    mkdirSync(file);
  });
  expect(await follow("j1")).toBe(3);
});

it("closes the watcher when follow throws", async () => {
  await record(false);
  await expect(follow("j1")).rejects.toThrow("lost its supervisor");
  expect(close).toHaveBeenCalledOnce();
});
