import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import { parseJobs, readLogs } from "../src/log.ts";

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
