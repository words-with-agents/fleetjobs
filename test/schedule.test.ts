import { expect, it } from "vite-plus/test";
import { scheduleStarts, scheduleWithBorrow } from "../src/policy.ts";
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
/** The end of a waiting reason, which names the job that holds the slot. */
const held = (id: string, time = "5s"): string => ` (job ${id} has held it for ${time})`;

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

it.each([5400, 0, -1])("keeps a short heavy job with limit %i out of light-1", (max) => {
  const short = job("s", { class: "short", estimate: 20, max });
  const queue = state({ queued: [short], running: busy });
  expect(schedule(queue)[0]).toHaveProperty("wait");
  expect(scheduleStarts(queue)).toEqual([]);
});

it("lends the light slot to a short job so a longer job can start too", () => {
  const queue = state({
    queued: [job("short", { class: "short" }), job("build")],
    running: [running("active", "heavy-1")],
  });
  for (const hosts of [[], [host]]) {
    const current = { ...queue, hosts };
    expect(scheduleStarts(current)).toEqual(schedule(current));
    expect(schedule(current)).toMatchObject([
      { id: "short", slot: "light-1" },
      { id: "build", slot: "heavy-2" },
    ]);
  }
  expect(scheduleWithBorrow(queue, false)[0]).toMatchObject({ slot: "heavy-2" });
  expect(schedule({ ...queue, running: [] })[0]).toMatchObject({ slot: "heavy-1" });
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

it("uses a host for light jobs only when it beats waiting here", () => {
  const queued = [job("lint", { lane: "light", estimate: 10 })];
  const runningLight = (estimate: number) => [running("x", "light-1", { estimate })];
  const queue = state({ queued, hosts: [host], running: runningLight(90) });
  expect(schedule(queue)).toEqual([{ id: "lint", start: host.name, finishAt: NOW + 25_000 }]);
  expect(scheduleStarts(queue)).toEqual(schedule(queue));
  expect(schedule({ ...queue, running: runningLight(18) })[0]).toHaveProperty("wait");
  expect(schedule({ ...queue, running: [], hosts: [{ ...host, speed: 10 }] })[0]).toMatchObject({
    slot: "light-1",
  });
});

it("keeps host slots for eligible heavy jobs and respects local-only light jobs", () => {
  const lint = job("lint", { lane: "light", estimate: 10 });
  const queued = [lint, job("build", { estimate: 10 })];
  const queue = state({ queued, hosts: [host], running: [...busy, running("z", "light-1")] });
  expect(scheduleStarts(queue)).toMatchObject([{ id: "build", start: host.name }]);
  expect(scheduleStarts({ ...queue, queued: [{ ...lint, remote: "never" }] })).toEqual([]);
  expect(scheduleStarts({ ...queue, queued: [lint], hosts: [{ ...host, busy: "down" }] })).toEqual(
    [],
  );
});

it("uses just one slot on an idle host in fair-share order", () => {
  const queue = state({
    queued: [job("new", { lane: "light" }), job("old", { lane: "light", submittedAt: NOW - 1000 })],
    hosts: [{ ...host, slots: 2 }],
    local: { memAvailableKb: 0, idle: false, lightRoom: false },
  });
  const starts = scheduleStarts(queue);
  expect(starts).toMatchObject([{ id: "old", start: host.name }]);
  expect(starts).toEqual(schedule(queue).filter((d) => "start" in d));
  expect(scheduleStarts({ ...queue, hosts: [{ ...host, slots: 2, running: 1 }] })).toEqual([]);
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
    { id: "a", wait: `heavy-1 frees first${held("x")}` },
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

const fast = { name: "far", slots: 1, running: 0, syncSeconds: 5, speed: 2 };
const GB = 1024 * 1024;

it("keeps a job that must stay local here when a host would finish it sooner", () => {
  const queue = (remote: Job["remote"]) =>
    state({ queued: [job("a", { remote })], running: busy, hosts: [fast] });
  expect(schedule(queue("auto"))).toEqual([{ id: "a", start: "far", finishAt: NOW + 35_000 }]);
  expect(schedule(queue("never"))).toEqual([{ id: "a", wait: `heavy-1 frees first${held("x")}` }]);
  expect(scheduleStarts(queue("never"))).toEqual([]);

  const short = { ...queue("never"), local: { ...state().local, memAvailableKb: 3 * GB } };
  expect(schedule(short)).toEqual([{ id: "a", wait: "less than 4 GB of memory is free" }]);
});

it("starts a remote failure being confirmed 30 minutes ahead, whatever its worktree used", () => {
  const first = (waitedMs: number) =>
    schedule(
      state({
        queued: [job("old", { submittedAt: NOW - waitedMs }), job("check", { class: "confirm" })],
        running: [running("x", "heavy-1"), running("l", "light-1")],
        usage: { check: 1e9 },
      }),
    )[0];
  expect(first(1_799_000)).toEqual({
    id: "check",
    start: "local",
    slot: "heavy-2",
    finishAt: NOW + 60_000,
  });
  expect(first(1_801_000)!.id).toBe("old");
});

it("puts a short job ten minutes ahead of a normal one", () => {
  const first = (waitedMs: number) =>
    schedule(
      state({
        queued: [job("normal", { submittedAt: NOW - waitedMs }), job("quick", { class: "short" })],
        running: [running("x", "heavy-1"), running("l", "light-1")],
      }),
    )[0]!.id;
  expect(first(599_000)).toBe("quick");
  expect(first(601_000)).toBe("normal");
});

it("charges a worktree for the heavy slots its jobs hold now", () => {
  const first = (holder: Partial<Job>) =>
    schedule(
      state({
        queued: [job("mine", { worktree: "w", submittedAt: NOW - 50_000 }), job("other")],
        running: [running("x", "heavy-1", { worktree: "w", startedAt: NOW - 100_000, ...holder })],
      }),
    )[0]!.id;
  expect(first({})).toBe("other");
  // Time in a light slot or on a host is not heavy time here.
  expect(first({ slot: "light-1" })).toBe("mine");
  expect(first({ where: "far", slot: undefined })).toBe("mine");
});

it("skips a host that says it is busy and fills only its free slots", () => {
  const two = { ...fast, slots: 2 };
  const queued = [job("a"), job("b"), job("c")];
  const places = (hosts: QueueState["hosts"]) =>
    schedule(state({ queued, running: busy, hosts })).map((d) => ("start" in d ? d.start : "wait"));
  expect(places([{ ...two, busy: "CPU pressure 80%" }])).toEqual(["wait", "wait", "wait"]);
  expect(places([two, { ...two }])).toEqual(["far", "far", "wait"]);
  expect(places([{ ...two, running: 2 }, two])).toEqual(["wait", "wait", "wait"]);
  expect(places([two])).toEqual(["far", "far", "wait"]);
  expect(places([{ ...two, running: 1 }])).toEqual(["far", "wait", "wait"]);
  expect(places([{ ...two, running: 2 }])).toEqual(["wait", "wait", "wait"]);
});

it("uses light-2 before a fast host when the light lane has room", () => {
  const queue = (lightRoom: boolean) =>
    state({
      queued: [job("lint", { lane: "light" })],
      running: [running("l", "light-1")],
      local: { memAvailableKb: 16 * GB, idle: true, lightRoom },
      hosts: [fast],
    });
  expect(schedule(queue(false))).toMatchObject([{ id: "lint", start: fast.name }]);
  expect(schedule(queue(true))).toMatchObject([{ id: "lint", start: "local", slot: "light-2" }]);
});

it("names the job that holds the slot a job waits for and its time there, without its arguments", () => {
  const preflight = running("p", "light-1", {
    lane: "light",
    argv: ["bash", "preflight", "--token=hunter2"],
    startedAt: NOW - 250_000,
  });
  const [decision] = schedule(
    state({ queued: [job("lint", { lane: "light" })], running: [preflight] }),
  );
  expect(decision).toEqual({
    id: "lint",
    wait: `light-1 frees first${held("p", "4 min")}`,
  });
});

it("lends light-1 to short jobs only, and never light-2", () => {
  const roomy = { memAvailableKb: 16 * GB, idle: false, lightRoom: true };
  expect(schedule(state({ queued: [job("a")], running: busy, local: roomy }))).toEqual([
    { id: "a", wait: `heavy-1 frees first${held("x")}` },
  ]);
  const decisions = schedule(
    state({
      queued: [job("s1", { class: "short" }), job("s2", { class: "short" })],
      running: busy,
      local: roomy,
    }),
  );
  expect(decisions).toMatchObject([{ id: "s1", start: "local", slot: "light-1" }, { id: "s2" }]);
  expect(decisions[1]).toHaveProperty("wait");
});

it("holds a busy slot for the job that waits for it", () => {
  const decisions = schedule(
    state({
      queued: [
        job("long", { estimate: 600, submittedAt: NOW - 1000 }),
        job("quick", { estimate: 60 }),
      ],
      running: [
        running("x", "heavy-1", { estimate: 20, startedAt: NOW - 5000 }),
        running("y", "heavy-2", { estimate: 600, startedAt: NOW - 5000 }),
      ],
    }),
  );
  // heavy-1 frees in 15 s and `long` holds it until 615 s, so `quick` is done sooner behind heavy-2, at 655 s.
  expect(decisions).toEqual([
    { id: "long", wait: `heavy-1 frees first${held("x")}` },
    { id: "quick", wait: `heavy-2 frees first${held("y")}` },
  ]);
});

it("expects a job past its estimate to take half as long again", () => {
  const decisions = schedule(
    state({
      queued: [job("a", { estimate: 30 })],
      running: [
        running("x", "heavy-1", { estimate: 10, startedAt: NOW - 40_000 }),
        running("y", "heavy-2", { startedAt: NOW - 5000 }),
      ],
      hosts: [{ ...fast, syncSeconds: 22 }],
    }),
  );
  // heavy-1 is 40 s into a 10 s estimate, so it frees in 20 s: 50 s there against 55 s behind
  // heavy-2, which assumes 60 s for a job without history, and 37 s on the host.
  expect(decisions).toEqual([{ id: "a", start: "far", finishAt: NOW + 37_000 }]);
  const slower = schedule(
    state({
      queued: [job("a", { estimate: 30 })],
      running: [
        running("x", "heavy-1", { estimate: 10, startedAt: NOW - 40_000 }),
        running("y", "heavy-2", { startedAt: NOW - 5000 }),
      ],
      hosts: [{ ...fast, syncSeconds: 36 }],
    }),
  );
  expect(slower).toEqual([{ id: "a", wait: `heavy-1 frees first${held("x", "40s")}` }]);
});

it("holds only heavy jobs while between 2 and 4 GB are free", () => {
  const queue = state({
    queued: [job("a"), job("s", { class: "short" }), job("l", { lane: "light" })],
    local: { memAvailableKb: 3 * GB, idle: true, lightRoom: true },
  });
  expect(schedule(queue)).toMatchObject([
    { id: "l", start: "local", slot: "light-1" },
    { id: "s", wait: "less than 4 GB of memory is free" },
    { id: "a", wait: "less than 4 GB of memory is free" },
  ]);
  expect(scheduleStarts(queue)).toEqual(schedule(queue).filter((d) => "start" in d));
});

it("leaves a host slot for another checkout while its mirror is in use", () => {
  const queue = state({
    queued: [job("same", { worktree: "active" }), job("other")],
    running: [...busy, running("active", "", { where: host.name })],
    hosts: [{ ...host, slots: 2, running: 1, speed: 2 }],
  });
  expect(schedule(queue)[0]).toHaveProperty("wait");
  expect(scheduleStarts(queue)).toMatchObject([{ id: "other", start: host.name }]);
});

it("uses a second host for the same checkout in one round", () => {
  const queue = state({
    queued: [job("a"), job("b", { worktree: "a" })],
    running: busy,
    hosts: [
      { ...host, slots: 2, speed: 2 },
      { ...host, name: "second", speed: 1 },
    ],
  });
  expect(scheduleStarts(queue)).toEqual(schedule(queue));
  expect(schedule(queue)).toMatchObject([
    { id: "a", start: host.name },
    { id: "b", start: "second" },
  ]);
});
