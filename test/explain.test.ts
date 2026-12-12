import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { explainSchedule, localPressure, schedule } from "../src/schedule.ts";
import { localState } from "../src/local.ts";
import type { Job, QueueState } from "../src/schema.ts";

const NOW = 1_000_000;
const GB = 1024 * 1024;

const job = (id: string, extra: Partial<Job> = {}): Job => ({
  schema: "fleetjobs/job@1",
  id,
  key: id,
  cwd: "/secret/path",
  argv: ["pnpm", "build", "--token=hunter2"],
  lane: "heavy",
  class: "normal",
  worktree: id,
  max: 1200,
  remote: "auto",
  env: { TOKEN: "hunter2" },
  state: "queued",
  submittedAt: NOW,
  owner: { pid: 1, start: 0 },
  attempts: [],
  ...extra,
});

const running = (id: string, slot: string): Job =>
  job(id, { state: "running", where: "local", slot, startedAt: NOW - 5000, estimate: 100 });

const state = (extra: Partial<QueueState> = {}): QueueState => ({
  now: NOW,
  queued: [],
  running: [],
  usage: {},
  local: { memAvailableKb: 16 * GB, idle: false, lightRoom: false },
  hosts: [],
  ...extra,
});

const host = { name: "far", slots: 1, running: 0, syncSeconds: 15, speed: 2 };

it("explains a remote pick with every option the scheduler weighed", () => {
  const s = state({
    queued: [job("a", { estimate: 100 })],
    running: [running("x", "heavy-1"), running("y", "heavy-2")],
    hosts: [host],
  });
  const { decisions, reasons } = explainSchedule(s);
  expect(decisions).toEqual(schedule(s, "default"));
  expect(decisions).toEqual([{ id: "a", start: "far", finishAt: NOW + 65_000 }]);
  expect(reasons).toEqual([
    {
      id: "a",
      estimate: 100,
      estimateAssumed: false,
      options: [
        { where: "far", freeAt: NOW, overhead: 15, speed: 2, finishAt: NOW + 65_000 },
        {
          where: "local",
          slot: "heavy-1",
          freeAt: NOW + 95_000,
          overhead: 0,
          speed: 1,
          finishAt: NOW + 195_000,
        },
        {
          where: "local",
          slot: "heavy-2",
          freeAt: NOW + 95_000,
          overhead: 0,
          speed: 1,
          finishAt: NOW + 195_000,
        },
      ],
    },
  ]);
});

it("shows the best place being busy when the job waits, and an assumed estimate", () => {
  const s = state({
    queued: [job("a")],
    running: [running("x", "heavy-1"), running("y", "heavy-2")],
  });
  const { decisions, reasons } = explainSchedule(s);
  expect(decisions).toEqual([{ id: "a", wait: "heavy-1 frees first" }]);
  expect(reasons[0]).toMatchObject({ estimate: 60, estimateAssumed: true });
  expect(reasons[0]!.options[0]!.freeAt).toBeGreaterThan(NOW);
});

it("reports the memory gate and matches schedule when memory is short", () => {
  const s = state({
    queued: [job("a"), job("b", { lane: "light" })],
    local: { memAvailableKb: 1 * GB, idle: false, lightRoom: false },
  });
  const { decisions, reasons } = explainSchedule(s);
  expect(decisions).toEqual(schedule(s, "default"));
  expect(reasons.map((r) => r.memory)).toEqual([
    { needKb: 2 * GB, availableKb: GB },
    { needKb: 4 * GB, availableKb: GB },
  ]);
});

it("names the local memory gate when a host wins because this machine is short", () => {
  const s = state({
    queued: [job("a")],
    local: { memAvailableKb: GB, idle: false, lightRoom: false },
    hosts: [host],
  });
  const { decisions, reasons } = explainSchedule(s);
  expect(decisions).toEqual(schedule(s, "default"));
  expect(decisions[0]).toMatchObject({ start: "far" });
  expect(reasons[0]!.options.map((o) => o.where)).toEqual(["far"]);
  expect(reasons[0]!.memory).toEqual({ needKb: 4 * GB, availableKb: GB });
});

it("carries no arguments, paths or environment", () => {
  const s = state({ queued: [job("a")] });
  const text = JSON.stringify(explainSchedule(s).reasons);
  expect(text).not.toMatch(/hunter2|secret|pnpm/);
});

it("tells unavailable pressure from a real 100", async () => {
  const proc = await mkdtemp(join(tmpdir(), "fleetjobs-pressure-"));
  try {
    await writeFile(join(proc, "meminfo"), `MemAvailable: ${16 * GB} kB\n`);
    expect(localPressure(proc)).toEqual({ cpuSome: null, ioFull: null, memoryFull: null });
    const missing = localState(proc);
    await mkdir(join(proc, "pressure"));
    const line = (kind: string) => `${kind} avg10=100.00 avg60=0.00 avg300=0.00 total=0\n`;
    await writeFile(join(proc, "pressure/cpu"), line("some"));
    await writeFile(join(proc, "pressure/io"), line("full"));
    await writeFile(join(proc, "pressure/memory"), line("full"));
    expect(localPressure(proc)).toEqual({ cpuSome: 100, ioFull: 100, memoryFull: 100 });
    expect(localState(proc)).toEqual(missing);
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});
