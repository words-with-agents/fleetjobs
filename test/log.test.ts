import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import { parseJobs, parseText, readLogs } from "../src/log.ts";

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const logs = readLogs([fixture("heavy.log"), fixture("heavy-remote.log"), fixture("jobs.jsonl")]);

it("reads every job line of heavy.log under fleetjobs' slot names", () => {
  const bash = logs.jobs.filter((job) => job.cwd !== "/w/e");
  expect(bash.map((job) => job.slot)).toEqual([
    "heavy-1",
    "heavy-2",
    "light-1",
    "none",
    "remote-servarica",
    "light-1",
    "heavy-3",
  ]);
  expect(bash[1]).toMatchObject({
    lane: "heavy",
    waited: 5,
    ran: 15,
    exit: 1,
    worktree: "bbbb2222",
  });
  expect(bash[1]!.end).toBe(new Date(2026, 11, 1, 10, 0, 20).getTime() / 1000);
});

it("keeps a command's later lines with its record", () => {
  expect(logs.jobs[5]!.command).toBe("sh -c echo one\necho two");
  expect(logs.unparsed.map((u) => u.text)).toEqual(["not json"]);
});

it("reads night runs, remote runs, probes and confirms", () => {
  expect(logs.night).toMatchObject([{ id: "1203-161936-239587", exit: 0, cwd: "/w/d" }]);
  expect(logs.remote).toMatchObject([
    { host: "servarica", exit: 0, sync: 4, total: 50, waited: 10, command: "pnpm build" },
  ]);
  expect(logs.probes.map((p) => [p.state, p.detail])).toEqual([
    ["busy", "CPU pressure 55%"],
    ["ok", "2 load 0.5/4"],
  ]);
  expect(logs.confirms).toMatchObject([{ host: "servarica", localExit: 0, remoteExit: 1 }]);
});

it("reads final jobs from jobs.jsonl", () => {
  expect(logs.jobs.filter((job) => job.cwd === "/w/e")).toMatchObject([
    { slot: "heavy-2", waited: 4, ran: 20, exit: 0, command: "pnpm build" },
    { slot: "remote-servarica", waited: 10, ran: 60, exit: 1, command: "pnpm test" },
  ]);
});

it("reports a line that starts like no record", () => {
  expect(parseText("hello\n", "x").unparsed).toEqual([{ file: "x", line: 1, text: "hello" }]);
  expect(
    parseText("2026-12-01 10:00:00 heavy slimbook-heavy.lock oops\n", "x").unparsed,
  ).toHaveLength(1);
  expect(parseJobs("", "x").jobs).toEqual([]);
});
