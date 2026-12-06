import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import { parseText, readLogs } from "../src/log.ts";
import { replay } from "../src/replay.ts";

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

it("sums what it parsed", () => {
  const logs = readLogs([fixture("heavy.log"), fixture("heavy-remote.log"), fixture("jobs.jsonl")]);
  expect(replay(logs, { policy: "bash" }).parsed).toEqual({
    jobs: 9,
    exit75: 1,
    waited: 272,
    ran: 188,
    unparsed: 1,
  });
});

// Two builds hold both heavy slots for 100 s; a third arrives 10 s in and waits for one.
const busy = parseText(
  [
    "2026-12-01 10:01:40 heavy slimbook-heavy.lock waited=0 ran=100 exit=0 wt=aaaa /w/a: pnpm build",
    "2026-12-01 10:01:40 heavy slimbook-heavy-2.lock waited=0 ran=100 exit=0 wt=bbbb /w/b: pnpm build",
    "2026-12-01 10:01:50 heavy slimbook-heavy.lock waited=90 ran=10 exit=0 wt=cccc /w/c: pnpm test",
    "",
  ].join("\n"),
  "busy.log",
);

it("waits as long as the log when the bash rules replay it", () => {
  const report = replay(busy, { policy: "bash" });
  expect(report.lanes.heavy.simulated).toEqual(report.lanes.heavy.logged);
  expect(report.days).toEqual([
    { day: "2026-12-01", logged: { heavy: 90, light: 0 }, simulated: { heavy: 90, light: 0 } },
  ]);
});

it("can't beat a full Slimbook without hosts", () => {
  expect(replay(busy, { policy: "default" }).lanes.heavy.simulated.total).toBe(90);
});
