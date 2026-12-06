import { expect, it } from "vite-plus/test";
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
    "bash",
  );
  expect(decisions).toEqual([
    { id: "c", start: "local", slot: "heavy-1" },
    { id: "b", start: "local", slot: "heavy-2" },
    { id: "a", wait: "all heavy slots are busy" },
  ]);
});

it("opens heavy-3 only while Slimbook is idle", () => {
  expect(schedule(state({ queued: [job("a")], running: busy }), "bash")).toEqual([
    { id: "a", wait: "all heavy slots are busy" },
  ]);
  const idle = state({
    queued: [job("a")],
    running: busy,
    local: { ...state().local, idle: true },
  });
  expect(schedule(idle, "bash")).toEqual([{ id: "a", start: "local", slot: "heavy-3" }]);
});

it("lends light-1 to a short heavy job while no light job waits", () => {
  const short = job("s", { class: "short" });
  expect(schedule(state({ queued: [short], running: busy }), "bash")).toEqual([
    { id: "s", start: "local", slot: "light-1" },
  ]);
  const lint = job("l", { lane: "light" });
  expect(schedule(state({ queued: [short, lint], running: busy }), "bash")).toEqual([
    { id: "l", start: "local", slot: "light-1" },
    { id: "s", wait: "all heavy slots are busy" },
  ]);
});

it("runs long jobs one at a time", () => {
  const decisions = schedule(
    state({
      queued: [job("long", { class: "long" }), job("next")],
      running: [running("x", "heavy-1", { startedAt: NOW - 1_300_000 })],
    }),
    "bash",
  );
  expect(decisions).toEqual([
    { id: "next", start: "local", slot: "heavy-2" },
    {
      id: "long",
      wait: "another long job holds a slot, and long jobs run here one at a time",
    },
  ]);
});

it("offloads a waiting job after 10 seconds", () => {
  const fresh = state({
    queued: [job("a", { submittedAt: NOW - 5000 })],
    running: busy,
    hosts: [host],
  });
  expect(schedule(fresh, "bash")).toEqual([{ id: "a", wait: "all heavy slots are busy" }]);
  const waited = { ...fresh, queued: [job("a", { submittedAt: NOW - 11_000 })] };
  expect(schedule(waited, "bash")).toEqual([{ id: "a", start: "servarica" }]);
});

it("holds every job while memory is short", () => {
  const low = state({
    queued: [job("a"), job("l", { lane: "light" })],
    local: { memAvailableKb: 1024 * 1024, idle: true, lightRoom: true },
  });
  for (const policy of ["bash", "default"] as const)
    expect(schedule(low, policy).map((d) => "wait" in d && d.wait)).toEqual([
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
    "default",
  );
  // heavy-1 frees in 15 s, so `a` finishes there at 75 s and `b` would at 135 s; servarica takes 5 + 120 s.
  expect(decisions).toEqual([
    { id: "a", wait: "heavy-1 frees first" },
    { id: "b", start: "servarica", finishAt: NOW + 125_000 },
  ]);
});
