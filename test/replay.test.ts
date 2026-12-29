import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import { parseJobs, readLogs } from "../src/log.ts";
import { replay, replayText } from "../src/replay.ts";
import type { Job } from "../src/schema.ts";

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

it("sums what it parsed", () => {
  expect(replay(readLogs([fixture("jobs.jsonl")])).parsed).toEqual({
    jobs: 2,
    slotless: 0,
    exit75: 0,
    waited: 14,
    ran: 80,
    unparsed: 1,
  });
});

const T = new Date(2026, 11, 1, 10, 0, 0).getTime() / 1000;

/** A final record of a job submitted `at` seconds past T that waited and ran as given. */
const record = (id: string, slot: string, at: number, waited: number, ran: number): Job => ({
  schema: "fleetjobs/job@1",
  id,
  key: id,
  cwd: `/w/${id}`,
  argv: ["pnpm", "build"],
  lane: "heavy",
  class: "normal",
  worktree: `/w/${id}`,
  max: 1200,
  remote: "auto",
  state: "done",
  submittedAt: T + at,
  startedAt: T + at + waited,
  endedAt: T + at + waited + ran,
  where: "local",
  slot,
  exit: 0,
  owner: { pid: 1, start: 0 },
  attempts: [],
});

it("reports incomplete records without losing the jobs around them", () => {
  const job = record("first", "heavy-1", 0, 0, 20);
  const lines = [
    job,
    { ...job, argv: undefined },
    { ...job, argv: "pnpm build" },
    { ...job, submittedAt: undefined },
    { ...job, slot: 1 },
    { ...job, where: undefined },
    { ...job, startedAt: undefined },
    { ...job, startedAt: undefined, where: undefined },
    { ...job, startedAt: undefined, where: undefined, slot: undefined, exit: 75 },
    record("last", "heavy-1", 30, 0, 10),
  ];
  const logs = parseJobs(lines.map((line) => JSON.stringify(line)).join("\n"), "jobs.jsonl");
  expect(logs.unparsed.map((line) => line.line)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  expect(replay(logs).parsed).toMatchObject({ jobs: 3, ran: 30, unparsed: 7 });
});

it("counts a completed slotless run only in the parsed totals", () => {
  const job = record("dev", "heavy-1", 0, 0, 20);
  delete job.slot;
  const logs = parseJobs(JSON.stringify(job), "jobs.jsonl");
  expect(logs.jobs[0]).toMatchObject({ slot: "slotless", ran: 20 });
  const report = replay(logs, { hosts: [{ name: "build-box", slots: 1 }] });
  expect(report.parsed).toMatchObject({ jobs: 1, slotless: 1, ran: 20 });
  expect(report.lanes.heavy.logged.jobs).toBe(0);
  expect(report.unplaced.heavy).toBe(0);
  expect(report.days).toEqual([]);
});

it("starts a light job on a host while both light slots are occupied", () => {
  const jobs = [
    { ...record("a", "light-1", 0, 0, 120), remote: "never" },
    { ...record("b", "light-2", 0, 0, 120), remote: "never" },
    record("test", "light-1", 1, 119, 10),
  ];
  const logs = parseJobs(
    jobs.map((job) => JSON.stringify({ ...job, lane: "light" })).join("\n"),
    "jobs.jsonl",
  );
  expect(replay(logs).lanes.light.simulated.total).toBe(119);
  const report = replay(logs, { hosts: [{ name: "build-box", slots: 1 }] });
  expect(report.lanes.light.simulated).toMatchObject({ jobs: 3, total: 0 });
});

it("counts a repeated host once when four builds arrive together", () => {
  const lines = Array.from({ length: 4 }, (_, i) =>
    JSON.stringify({ ...record(String(i), "heavy-1", 0, i * 60, 60), where: "box" }),
  );
  const logs = parseJobs(lines.join("\n"), "burst.jsonl");
  const box = { name: "box", slots: 1 };
  const single = replay(logs, { hosts: [box] });
  expect(single.lanes.heavy.simulated).toMatchObject({ jobs: 4, total: 360, p90: 180 });
  expect(replay(logs, { hosts: [box, { ...box }] })).toEqual(single);
  expect(replay(logs, { hosts: [{ ...box, slots: 3 }, box] })).toEqual(single);

  const pair = replay(logs, { hosts: [box, { name: "other", slots: 1 }] });
  expect(pair.lanes.heavy.simulated).toMatchObject({ jobs: 4, total: 120, p90: 60 });
});

it("reports a remote-only job as unplaced without a host and places it with one", () => {
  const remote = { ...record("remote", "heavy-1", 0, 10, 60), where: "build-box" };
  delete remote.slot;
  const logs = parseJobs(JSON.stringify(remote), "jobs.jsonl");
  const withoutHost = replay(logs);
  expect(withoutHost.unplaced).toEqual({ heavy: 1, light: 0 });
  expect(withoutHost.lanes.heavy.logged.total).toBe(10);
  expect(withoutHost.lanes.heavy.simulated.jobs).toBe(0);
  expect(replayText(withoutHost)).not.toContain("%");
  expect(withoutHost.days[0]?.simulated.heavy).toBe(0);
  const withHost = replay(logs, { hosts: [{ name: "build-box", slots: 1 }] });
  expect(withHost.unplaced.heavy).toBe(0);
  expect(withHost.lanes.heavy.simulated).toMatchObject({ jobs: 1, total: 0 });
  expect(replayText(withHost)).toContain("(-100%)");
});

// Two builds hold both heavy slots for 100 s; a third arrives 10 s in and waits for one.
const busy = parseJobs(
  [
    record("a", "heavy-1", 0, 0, 100),
    record("b", "heavy-2", 0, 0, 100),
    record("c", "heavy-1", 10, 90, 10),
  ]
    .map((job) => JSON.stringify(job))
    .join("\n"),
  "busy.jsonl",
);

it("can't beat a full machine without hosts", () => {
  const report = replay(busy);
  expect(report.lanes.heavy.simulated.total).toBe(90);
  expect(report.days).toEqual([
    { day: "2026-12-01", logged: { heavy: 90, light: 0 }, simulated: { heavy: 90, light: 0 } },
  ]);
});

it("expires a cancelled job while the last slot is busy and starts the next waiter", () => {
  const cancelled = record("cancelled", "heavy-1", 10, 15, 0);
  delete cancelled.startedAt;
  delete cancelled.where;
  delete cancelled.slot;
  cancelled.exit = 75;
  const lines = [
    record("first", "heavy-1", 0, 0, 100),
    cancelled,
    record("last", "heavy-1", 20, 80, 10),
  ];
  const report = replay(
    parseJobs(lines.map((job) => JSON.stringify(job)).join("\n"), "busy.jsonl"),
  );
  expect(report.lanes.heavy.simulated).toMatchObject({ jobs: 3, total: 95, max: 80 });
});

it.each([5400, 0, NaN])("respects a short job's limit of %i when replaying loans", (max) => {
  const lines = [
    { ...record("lint", "light-1", 0, 0, 1), lane: "light" },
    record("a", "heavy-1", 0, 0, 100),
    record("b", "heavy-2", 0, 0, 100),
    { ...record("c", "heavy-1", 10, 90, 10), class: "short", estimate: 20, max },
  ];
  const logs = parseJobs(lines.map((job) => JSON.stringify(job)).join("\n"), "busy.jsonl");
  expect(replay(logs).lanes.heavy.simulated.total).toBe(90);
});

it("requeues historical long light jobs as heavy but compares the original cohort", () => {
  const lines = [
    record("a", "heavy-1", 0, 0, 100),
    record("b", "heavy-2", 0, 0, 100),
    { ...record("c", "light-1", 10, 0, 10), lane: "light", max: 5400 },
  ];
  const logs = parseJobs(lines.map((job) => JSON.stringify(job)).join("\n"), "busy.jsonl");
  expect(replay(logs).lanes.light).toMatchObject({
    logged: { jobs: 1, total: 0 },
    simulated: { jobs: 1, total: 90 },
  });
});

it("reconsiders a slot when a zero estimate lets jobs share it at the same instant", () => {
  const lines = [
    { ...record("a", "light-1", 0, 0, 0), lane: "light" },
    { ...record("b", "light-1", 0, 0, 0), lane: "light" },
    { ...record("c", "light-1", 0, 0, 10), lane: "light" },
    { ...record("d", "heavy-1", 0, 0, 10), class: "short", estimate: 0 },
    record("e", "heavy-1", 0, 10, 10),
    record("f", "heavy-1", 0, 20, 0),
    record("g", "heavy-1", 0, 20, 10),
    record("h", "heavy-1", 0, 30, 10),
  ];
  const logs = parseJobs(lines.map((job) => JSON.stringify(job)).join("\n"), "busy.jsonl");
  expect(logs.unparsed).toEqual([]);
  expect(replay(logs).lanes.heavy.simulated).toMatchObject({ jobs: 5, total: 10, max: 10 });
});

it("starts the waiting job on a host at once", () => {
  const report = replay(busy, { hosts: [{ name: "build-box", slots: 1 }] });
  expect(report.lanes.heavy.simulated.total).toBe(0);
  expect(report.assumptions.hosts).toEqual([{ name: "build-box", slots: 1, speed: 1 }]);
});

it("accounts for prior usage even when a worktree is named __proto__", () => {
  const simulate = (worktree: string) => {
    const jobs = [
      { ...record("first", "heavy-1", 0, 0, 100), worktree },
      { ...record("older", "heavy-1", 10, 100, 50), worktree },
      record("newer", "heavy-1", 20, 80, 10),
    ];
    return replay(parseJobs(jobs.map((job) => JSON.stringify(job)).join("\n"), "jobs.jsonl"));
  };
  expect(simulate("__proto__")).toEqual(simulate("/w/shared"));
});

it("counts running jobs against the last slot count for a repeated host", () => {
  const lines = [0, 10, 10].map((at, i) => {
    const job = { ...record(String(i), "heavy-1", at, 0, 60), where: "build" };
    delete job.slot;
    return JSON.stringify(job);
  });
  const report = replay(parseJobs(lines.join("\n"), "jobs.jsonl"), {
    hosts: [
      { name: "build", slots: 1 },
      { name: "build", slots: 2 },
    ],
  });
  expect(report.lanes.heavy.simulated).toMatchObject({ jobs: 3, total: 50 });
});
