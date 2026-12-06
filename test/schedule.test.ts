import { expect, it } from "vite-plus/test";
import { schedule } from "../src/schedule.ts";
import type { Job, QueueState } from "../src/schema.ts";

const job = (id: string, submittedAt: number): Job => ({
  schema: "fleetjobs/job@1",
  id,
  key: id,
  cwd: "/tmp",
  argv: ["true"],
  lane: "heavy",
  class: "normal",
  worktree: "/tmp",
  max: 60,
  remote: "auto",
  state: "queued",
  submittedAt,
  owner: { pid: 1, start: 0 },
  attempts: [],
});

const state = (idle: boolean): QueueState => ({
  now: 10,
  queued: [job("b", 2), job("a", 1)],
  running: [],
  usage: {},
  local: { memAvailableKb: 1e7, idle, lightRoom: true },
  hosts: [],
});

it("starts the oldest job locally and holds the rest", () => {
  expect(schedule(state(true), "default")).toEqual([
    { id: "a", start: "local" },
    { id: "b", wait: "behind an older job" },
  ]);
});

it("holds every job while local is busy", () => {
  expect(schedule(state(false), "bash").every((d) => "wait" in d)).toBe(true);
});
