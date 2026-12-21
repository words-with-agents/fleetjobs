import { expect, it } from "vite-plus/test";
import { scheduleStarts } from "../src/policy.ts";
import { schedule } from "../src/schedule.ts";
import type { Job, QueueState } from "../src/schema.ts";

const NOW = 1_000_000;

const job = (id: string, extra: Partial<Job> = {}): Job => ({
  schema: "fleetjobs/job@1",
  id,
  key: id,
  cwd: "/w",
  argv: ["pnpm", "build"],
  lane: "heavy",
  class: "normal",
  worktree: id,
  max: 1200,
  remote: "auto",
  state: "queued",
  submittedAt: NOW,
  owner: { pid: 1, start: 0 },
  attempts: [],
  ...extra,
});

const running = (id: string, slot: string, extra: Partial<Job> = {}): Job =>
  job(id, { state: "running", where: "local", slot, startedAt: NOW - 5000, ...extra });

const state = (extra: Partial<QueueState> = {}): QueueState => ({
  now: NOW,
  queued: [],
  running: [],
  usage: {},
  local: { memAvailableKb: 16 * 1024 * 1024, idle: false, lightRoom: false },
  hosts: [],
  ...extra,
});

const host = { name: "servarica", slots: 1, running: 0, syncSeconds: 5, speed: 0.5 };
const busy = [running("x", "heavy-1"), running("y", "heavy-2")];

it("starts the worktree that used least first", () => {
  const decisions = schedule(
    state({
      queued: [job("a", { submittedAt: NOW - 100_000 }), job("b"), job("c")],
      usage: { a: 5000, b: 10 },
    }),
  );
  expect(decisions.map((d) => d.id)).toEqual(["c", "b", "a"]);
  expect(decisions.slice(0, 2)).toMatchObject([
    { id: "c", start: "local", slot: "heavy-1" },
    { id: "b", start: "local", slot: "heavy-2" },
  ]);
  expect(decisions[2]).toHaveProperty("wait");
});

it("opens heavy-3 only while the machine is idle", () => {
  expect(schedule(state({ queued: [job("a")], running: busy }))[0]).toHaveProperty("wait");
  const idle = state({
    queued: [job("a")],
    running: busy,
    local: { ...state().local, idle: true },
  });
  expect(schedule(idle)).toMatchObject([{ id: "a", start: "local", slot: "heavy-3" }]);
});

it("lends light-1 to a short heavy job while no light job waits", () => {
  const short = job("s", { class: "short" });
  expect(schedule(state({ queued: [short], running: busy }))).toMatchObject([
    { id: "s", start: "local", slot: "light-1" },
  ]);
  const lint = job("l", { lane: "light" });
  const decisions = schedule(state({ queued: [short, lint], running: busy }));
  expect(decisions[0]).toMatchObject({ id: "l", start: "local", slot: "light-1" });
  expect(decisions[1]).toMatchObject({ id: "s" });
  expect(decisions[1]).toHaveProperty("wait");
});

it("holds every job while memory is short", () => {
  const low = state({
    queued: [job("a"), job("l", { lane: "light" })],
    local: { memAvailableKb: 1024 * 1024, idle: true, lightRoom: true },
  });
  expect(schedule(low).map((d) => "wait" in d && d.wait)).toEqual([
    "less than 2 GB of memory is free",
    "less than 4 GB of memory is free",
  ]);
});

it("sends a job where it finishes first, counting the copy and the host's speed", () => {
  const nearlyDone = [
    running("x", "heavy-1", { estimate: 20, startedAt: NOW - 5000 }),
    running("y", "heavy-2", { estimate: 600, startedAt: NOW - 5000 }),
  ];
  const decisions = schedule(
    state({
      queued: [job("a", { estimate: 60 }), job("b", { estimate: 60 })],
      running: nearlyDone,
      hosts: [host],
    }),
  );
  // heavy-1 frees in 15 s, so `a` finishes there at 75 s and `b` would at 135 s; servarica takes 5 + 120 s.
  expect(decisions).toEqual([
    { id: "a", wait: "heavy-1 frees first" },
    { id: "b", start: "servarica", finishAt: NOW + 125_000 },
  ]);
});

it("gives the last slot to the older job on a fractional score tie", () => {
  const decisions = schedule(
    state({
      queued: [job("new"), job("old", { submittedAt: NOW - 1700 })],
      running: [running("active", "heavy-1", { worktree: "old", startedAt: NOW - 1100 })],
      usage: { old: 0.6 },
    }),
  );
  expect(decisions[0]).toMatchObject({ id: "old", slot: "heavy-2" });
});

it("scheduleStarts matches the start decisions of schedule across local, borrow, and remote queues", () => {
  const scenarios: QueueState[] = [
    state({
      queued: [
        job("a", { submittedAt: NOW - 100_000 }),
        job("b"),
        job("c"),
        job("s", { class: "short" }),
      ],
      usage: { a: 5000, b: 10 },
      local: { memAvailableKb: 16 * 1024 * 1024, idle: true, lightRoom: true },
    }),
    state({
      queued: [
        job("l1", { lane: "light" }),
        job("l2", { lane: "light", submittedAt: NOW - 2000 }),
        job("l3", { lane: "light", submittedAt: NOW - 1000 }),
        job("s1", { class: "short" }),
        job("h1"),
      ],
      running: [running("x", "heavy-1")],
      local: { memAvailableKb: 16 * 1024 * 1024, idle: false, lightRoom: true },
    }),
    state({
      queued: [
        job("h1"),
        job("s1", { class: "short" }),
        job("s2", { class: "short", submittedAt: NOW - 5000 }),
      ],
      running: busy,
    }),
    state({
      queued: [
        job("a", { estimate: 60 }),
        job("b", { estimate: 60 }),
        job("c", { remote: "never" }),
      ],
      running: [
        running("x", "heavy-1", { estimate: 20, startedAt: NOW - 5000 }),
        running("y", "heavy-2", { estimate: 600, startedAt: NOW - 5000 }),
      ],
      hosts: [host],
    }),
    state({
      queued: [job("a"), job("l", { lane: "light" })],
      local: { memAvailableKb: 1024 * 1024, idle: true, lightRoom: true },
    }),
  ];
  for (const s of scenarios) {
    expect(scheduleStarts(s)).toEqual(schedule(s).filter((d) => "start" in d));
  }
});

it("requires a whole free host slot to start a job", () => {
  const queue = state({
    queued: [job("a")],
    running: busy,
    hosts: [{ ...host, speed: 10, slots: 1.5, running: 1 }],
  });
  expect(schedule(queue)[0]).toHaveProperty("wait");
  expect(scheduleStarts(queue)).toEqual([]);
});
