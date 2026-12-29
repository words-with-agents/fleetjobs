import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vite-plus/test";
import { defaultLogFiles, parseJobs, readLogs } from "../src/log.ts";
import { testJob } from "./job.ts";

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const logs = readLogs([fixture("jobs.jsonl")]);

it("reads final jobs from jobs.jsonl", () => {
  expect(logs.jobs).toMatchObject([
    {
      slot: "heavy-2",
      waited: 4,
      ran: 20,
      exit: 0,
      command: "pnpm build",
      class: "normal",
      remote: "auto",
    },
    { slot: "remote-servarica", waited: 10, ran: 60, exit: 1, command: "pnpm test" },
  ]);
});

it("reports a line that holds no final job", () => {
  expect(logs.unparsed).toEqual([{ file: fixture("jobs.jsonl"), line: 3, text: "not json" }]);
  expect(parseJobs('{"schema":"other@1"}\n', "x").unparsed).toHaveLength(1);
  expect(parseJobs("", "x").jobs).toEqual([]);
});

it("reports reversed timestamps without changing the waits of other jobs", () => {
  const valid = { ...testJob("/w", { endedAt: 24, exit: 0 }), startedAt: 4, where: "local" };
  const cancelled = { ...valid, startedAt: undefined, where: undefined, slot: undefined };
  const lines = [
    { ...valid, startedAt: valid.submittedAt - 0.1 },
    valid,
    { ...valid, endedAt: valid.startedAt - 1 },
    { ...cancelled, endedAt: valid.submittedAt - 1 },
    { ...cancelled, endedAt: valid.submittedAt },
  ];
  const parsed = parseJobs(lines.map((job) => JSON.stringify(job)).join("\n"), "jobs");
  expect(parsed.unparsed.map(({ line }) => line)).toEqual([1, 3, 4]);
  expect(parsed.jobs).toMatchObject([
    { waited: 4, ran: 20 },
    { slot: "none", waited: 0, ran: 0 },
  ]);
});

it("reports a log folder it cannot list but allows a missing one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fleetjobs-log-"));
  vi.stubEnv("FLEETJOBS_DIR", dir);
  try {
    expect(defaultLogFiles()).toEqual([]);
    await copyFile(fixture("jobs.jsonl"), join(dir, "log"));
    expect(defaultLogFiles).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("selects only the current and rolled job logs for replay by default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fleetjobs-log-"));
  vi.stubEnv("FLEETJOBS_DIR", dir);
  try {
    const log = join(dir, "log/jobs.jsonl");
    const rolled = `${log}.1796112070-42`;
    await mkdir(`${log}.1796112071-43`, { recursive: true });
    for (const file of [log, rolled, `${log}.bak`, `${rolled}.bak`])
      await copyFile(fixture("jobs.jsonl"), file);
    expect(defaultLogFiles()).toEqual([log, rolled]);
    expect(readLogs([`${log}.bak`]).jobs).toEqual(logs.jobs);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
