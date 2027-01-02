import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { testJob } from "./job.ts";
import { settle } from "./settle.ts";
import { cancel, status, submit, wait } from "../src/index.ts";
import {
  admit,
  classify,
  crowdsStall,
  expectedWait,
  isServer,
  localState,
  readLocalConfig,
  runLocal,
  systemMachine,
  usageFrom,
  usageJobs,
  type Machine,
} from "../src/local.ts";
import { addNight, decideNight, listNight, runNight, showNight } from "../src/night.ts";
import type { Job } from "../src/schema.ts";
import { jobDir, withLock } from "../src/store.ts";

const GB = 1024 * 1024;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-local-"));
});

afterEach(async () => {
  await settle(join(dir, "store"));
  await rm(dir, { recursive: true, force: true });
});

function job(patch: Partial<Job> = {}): Job {
  return { ...testJob(dir), ...patch };
}

interface Fake {
  mem?: number;
  cpu?: number;
  io?: number;
  memFull?: number;
  cgroup?: string;
}

/** A /proc with the files the rules read. */
async function fakeProc(root: string, fake: Fake = {}): Promise<void> {
  await mkdir(join(root, "pressure"), { recursive: true });
  await mkdir(join(root, "self"), { recursive: true });
  const line = (kind: string, avg: number): string =>
    `${kind} avg10=${avg}.50 avg60=0.00 avg300=0.00 total=0\n`;
  await writeFile(join(root, "meminfo"), `MemAvailable:   ${(fake.mem ?? 16) * GB} kB\n`);
  await writeFile(join(root, "pressure/cpu"), line("some", fake.cpu ?? 0));
  await writeFile(join(root, "pressure/io"), line("some", 0) + line("full", fake.io ?? 0));
  await writeFile(join(root, "pressure/memory"), line("some", 0) + line("full", fake.memFull ?? 0));
  await writeFile(
    join(root, "self/cgroup"),
    `0::${fake.cgroup ?? "/user.slice/session-1.scope"}\n`,
  );
}

/**
 * A fake systemd-run that logs its arguments and runs what follows `--`, and a fake systemctl
 * that answers `show -P <property> <unit>` from files in `state`: `Result` for a first scope,
 * `Result-retry` for the retry's.
 */
async function fakeMachine(
  root: string,
  fake: Fake = {},
  env: NodeJS.ProcessEnv = {},
): Promise<Machine> {
  await fakeProc(join(root, "proc"), fake);
  await mkdir(join(root, "state"), { recursive: true });
  await mkdir(join(root, "store"), { recursive: true });
  const systemdRun = join(root, "systemd-run");
  await writeFile(
    systemdRun,
    `#!/bin/sh
echo "$@" >> "$FAKE_LOG"
[ -n "$FAKE_NO_MANAGER" ] && exit 1
for a; do
  [ "$a" = -- ] && found=1
  case "$a" in --unit=*) export FAKE_UNIT="\${a#--unit=}" ;; esac
done
if [ -z "$found" ]; then
  case "$*" in *'--collect echo $$') echo "$FAKE_DOLLARS" ;; esac
  exit 0
fi
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
`,
    { mode: 0o755 },
  );
  const choom = join(root, "choom");
  await writeFile(choom, '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  const systemctl = join(root, "systemctl");
  await writeFile(
    systemctl,
    `#!/bin/sh
[ "$2" = kill ] && echo "$@" >> "$FAKE_LOG" && exit 1
if [ "$2" = is-active ]; then
  if [ -n "$FAKE_BUS_ERROR" ] && ! grep -q SIGKILL "$FAKE_LOG"; then exit 1; fi
  echo inactive
  exit 3
fi
[ "$2" = show ] || exit 0
case "$5" in
  *-retry.scope) f="$FAKE_STATE/$4-retry" ;;
  *) f="$FAKE_STATE/$4" ;;
esac
cat "$f" 2>/dev/null
exit 0
`,
    { mode: 0o755 },
  );
  const oomctl = join(root, "oomctl");
  await writeFile(oomctl, '#!/bin/sh\ncat "$FAKE_STATE/oomctl" 2>/dev/null || exit 1\n', {
    mode: 0o755,
  });
  return {
    proc: join(root, "proc"),
    cgroup: join(root, "cgroup"),
    systemdRun,
    systemctl,
    oomctl,
    choom,
    configFile: join(root, "config.json"),
    storeDir: join(root, "store"),
    env: {
      PATH: process.env.PATH,
      FAKE_LOG: join(root, "systemd-run.log"),
      FAKE_STATE: join(root, "state"),
      ...env,
    },
    uid: 1000,
    killAfterMs: 200,
    pollMs: 10,
  };
}

const run = (m: Machine, patch: Partial<Job>, lines: string[] = []) =>
  runLocal(job(patch), m, (line) => lines.push(line));

describe("the pressure and memory gates", () => {
  it("opens the third heavy slot only while cpu, io and memory have room", async () => {
    const proc = join(dir, "proc");
    await fakeProc(proc, { cpu: 5, io: 10, mem: 16 });
    expect(localState(proc)).toEqual({ memAvailableKb: 16 * GB, idle: true, lightRoom: true });
    await fakeProc(proc, { cpu: 10 });
    expect(localState(proc)).toMatchObject({ idle: false, lightRoom: true });
    await fakeProc(proc, { io: 25 });
    expect(localState(proc)).toMatchObject({ idle: false, lightRoom: true });
    await fakeProc(proc, { mem: 7 });
    expect(localState(proc)).toMatchObject({ idle: false, lightRoom: true });
  });

  it("opens the second light slot under 20% cpu pressure and 4 GB free", async () => {
    const proc = join(dir, "proc");
    await fakeProc(proc, { cpu: 19, mem: 4 });
    expect(localState(proc).lightRoom).toBe(true);
    await fakeProc(proc, { cpu: 20, mem: 4 });
    expect(localState(proc).lightRoom).toBe(false);
    await fakeProc(proc, { cpu: 0, mem: 3 });
    expect(localState(proc).lightRoom).toBe(false);
  });

  it("keeps the extra slots shut on a kernel without pressure stall info", async () => {
    const proc = join(dir, "proc");
    await fakeProc(proc);
    await rm(join(proc, "pressure"), { recursive: true });
    expect(localState(proc)).toMatchObject({ idle: false, lightRoom: false });
  });
});

describe("the slot counts", () => {
  const local = { memAvailableKb: 16 * GB, idle: true, lightRoom: true };
  const at = (slot: string, lane: Job["lane"] = "heavy"): Job =>
    job({ where: "local", slot, lane, state: "running" });

  it("reads the config on every call and falls back to the defaults", async () => {
    const file = join(dir, "config.json");
    expect(await readLocalConfig(file)).toEqual({ heavy: 2, idle: 1, light: 1, lightExtra: 1 });
    await writeFile(file, JSON.stringify({ local: { heavy: 1 } }));
    expect(await readLocalConfig(file)).toEqual({ heavy: 1, idle: 1, light: 1, lightExtra: 1 });
    await writeFile(file, JSON.stringify({ local: { heavy: 3, idle: 0 } }));
    expect(await readLocalConfig(file)).toMatchObject({ heavy: 3, idle: 0 });
  });

  it("admits a heavy job up to heavy plus idle, the extra only while the machine is idle", () => {
    const config = { heavy: 2, idle: 1, light: 1, lightExtra: 1 };
    const two = [at("heavy-1"), at("heavy-2")];
    expect(admit("heavy", "heavy-3", two, local, config)).toBe(true);
    expect(admit("heavy", "heavy-3", two, { ...local, idle: false }, config)).toBe(false);
    expect(admit("heavy", "heavy-3", [...two, at("heavy-3")], local, config)).toBe(false);
    expect(admit("heavy", "heavy-1", two, local, { ...config, heavy: 0, idle: 0 })).toBe(false);
  });

  it("admits a light job into a second slot only while the light lane has room", () => {
    const config = { heavy: 2, idle: 1, light: 1, lightExtra: 1 };
    const one = [at("light-1", "light")];
    expect(admit("light", "light-2", one, local, config)).toBe(true);
    expect(admit("light", "light-2", one, { ...local, lightRoom: false }, config)).toBe(false);
    // A short heavy job in the light slot counts against the light lane.
    expect(admit("heavy", "light-1", [at("light-1")], { ...local, lightRoom: false }, config)).toBe(
      false,
    );
  });

  it("holds a job back while less memory is free than its lane needs", () => {
    const config = { heavy: 2, idle: 1, light: 1, lightExtra: 1 };
    expect(admit("heavy", "heavy-1", [], { ...local, memAvailableKb: 3 * GB }, config)).toBe(false);
    expect(admit("light", "light-1", [], { ...local, memAvailableKb: 3 * GB }, config)).toBe(true);
    expect(admit("light", "light-1", [], { ...local, memAvailableKb: 1 * GB }, config)).toBe(false);
  });
});

/** Puts the slice above fleetjobs' in `folder`, stalled on memory `avg10` percent of the time. */
async function fakeSlice(folder: string, avg10: number, currentGb = 10): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "memory.pressure"),
    `some avg10=90.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=${avg10} avg60=0.00 avg300=0.00 total=0\n`,
  );
  await writeFile(join(folder, "memory.max"), `${22 * GB * 1024}\n`);
  await writeFile(join(folder, "memory.current"), `${Math.round(currentGb * GB * 1024)}\n`);
}

describe("a stall for lack of memory in the slice jobs share with the agents", () => {
  const other = job({ where: "local", slot: "heavy-1", state: "running" });

  it("keeps a job from joining another while the slice stalls or is nearly full", async () => {
    const m = await fakeMachine(dir, {}, { T3CODE_THREAD_ID: "thread" });
    await writeFile(join(m.env.FAKE_STATE!, "ControlGroup"), "/agents\n");
    const slice = join(m.cgroup, "agents");
    await fakeSlice(slice, 9.9, 17.2);
    expect(crowdsStall("heavy", [other], m)).toBe(false);
    await fakeSlice(slice, 10, 21.2);
    expect(crowdsStall("heavy", [other], m)).toBe(true);
    await fakeSlice(slice, 0, 22);
    expect(crowdsStall("heavy", [other], m)).toBe(true);
  });

  it("keeps a job from joining another when the slice has less room than its lane needs", async () => {
    const m = await fakeMachine(dir, {}, { T3CODE_THREAD_ID: "thread" });
    await writeFile(join(m.env.FAKE_STATE!, "ControlGroup"), "/agents\n");
    const slice = join(m.cgroup, "agents");
    // No stall yet and 16 GB free on the machine, but 3 GB below the MemoryHigh that systemd-oomd acts on.
    await fakeSlice(slice, 0, 17);
    await writeFile(join(slice, "memory.high"), `${20 * GB * 1024}\n`);
    expect(crowdsStall("heavy", [other], m)).toBe(true);
    expect(crowdsStall("light", [other], m)).toBe(false);
    expect(crowdsStall("heavy", [], m)).toBe(false);
    await writeFile(join(slice, "memory.stat"), `inactive_file ${1 * GB * 1024}\n`);
    expect(crowdsStall("heavy", [other], m)).toBe(false);
  });

  it("counts idle cache below memory.max while keeping the guard reserve free", async () => {
    const m = await fakeMachine(dir, {}, { T3CODE_THREAD_ID: "thread" });
    await writeFile(join(m.env.FAKE_STATE!, "ControlGroup"), "/agents\n");
    const slice = join(m.cgroup, "agents");
    await fakeSlice(slice, 0, 19);
    await writeFile(join(slice, "memory.stat"), `inactive_file ${2 * GB * 1024}\n`);
    expect(crowdsStall("heavy", [other], m)).toBe(false);
    await fakeSlice(slice, 0, 19.75);
    expect(crowdsStall("heavy", [other], m)).toBe(true);
    await fakeSlice(slice, 0, 21.75);
    await writeFile(join(slice, "memory.stat"), `inactive_file ${6 * GB * 1024}\n`);
    expect(crowdsStall("heavy", [other], m)).toBe(true);
  });

  it("ignores a stall while memory is free, as disk throttling causes", async () => {
    const m = await fakeMachine(dir, {}, { T3CODE_THREAD_ID: "thread" });
    await writeFile(join(m.env.FAKE_STATE!, "ControlGroup"), "/agents\n");
    const slice = join(m.cgroup, "agents");
    await fakeSlice(slice, 60);
    expect(crowdsStall("heavy", [other], m)).toBe(false);
    // The jobs' own slice near its MemoryHigh.
    const jobs = join(slice, "app-t3code-fleetjobs.slice");
    await mkdir(jobs);
    await writeFile(join(jobs, "memory.high"), `${16 * GB * 1024}\n`);
    await writeFile(join(jobs, "memory.current"), `${15.5 * GB * 1024}\n`);
    expect(crowdsStall("heavy", [other], m)).toBe(true);
    // Most of it idle file cache, which the kernel drops first.
    await writeFile(join(jobs, "memory.stat"), `anon 1\ninactive_file ${6 * GB * 1024}\n`);
    expect(crowdsStall("heavy", [other], m)).toBe(false);
    await rm(jobs, { recursive: true });
    await fakeProc(m.proc, { mem: 3 });
    expect(crowdsStall("heavy", [other], m)).toBe(true);
  });

  it("lets a job start when only dev servers and jobs on hosts run, or when it has no scope", async () => {
    const m = await fakeMachine(dir, {}, { T3CODE_THREAD_ID: "thread" });
    await writeFile(join(m.env.FAKE_STATE!, "ControlGroup"), "/agents\n");
    await fakeSlice(join(m.cgroup, "agents"), 60, 21.2);
    const server = job({ where: "local", state: "running" });
    const far = job({ where: "servarica", state: "running" });
    expect(crowdsStall("heavy", [server, far], m)).toBe(false);
    expect(
      crowdsStall("heavy", [other], { ...m, env: { ...m.env, FLEETJOBS_NO_SCOPE: "1" } }),
    ).toBe(false);
  });

  it("lets a job start where the slice does not run", async () => {
    expect(crowdsStall("heavy", [other], await fakeMachine(dir))).toBe(false);
  });
});

describe("the scheduler's inputs", () => {
  const done = (patch: Partial<Job>, seconds: number, endedAt = 1000): Job =>
    job({
      state: "done",
      exit: 0,
      endedAt,
      attempts: [{ where: "local", exit: 0, seconds }],
      ...patch,
    });

  it("counts a worktree's local slot-seconds with a half-life of 30 minutes", () => {
    const usage = usageFrom(
      [
        done({ worktree: "a" }, 100, 1000),
        done({ worktree: "a" }, 100, 1000 - 1800),
        done({ worktree: "b", lane: "light" }, 100),
        done({ worktree: "c" }, 100, 1000 - 9 * 1800),
      ],
      1000,
    );
    expect(Math.round(usage.a!)).toBe(150);
    expect(usage).not.toHaveProperty("b");
    expect(usage).not.toHaveProperty("c");
  });

  it("keeps local retries and rechecks the usage window between log reads", () => {
    const now = 20_000;
    const remote = { where: "host", exit: 1, seconds: 100 };
    const retry = done(
      { worktree: "retry", attempts: [remote, { where: "local", exit: 0, seconds: 10 }] },
      0,
      now + 1,
    );
    const oldest = done({ worktree: "oldest" }, 100, now - 4 * 3600);
    const logged = [
      retry,
      done({ lane: "light" }, 100, now),
      done({ attempts: [remote] }, 0, now),
      done({}, 100, now - 4 * 3600 - 1),
      oldest,
    ];
    const kept = usageJobs(logged, now);
    expect(kept).toEqual([retry, oldest]);
    expect(usageFrom(kept, now)).toEqual(usageFrom(logged, now));
    expect(usageFrom(kept, now + 1)).toEqual({ retry: 10 });
  });

  it("expects a wait from the jobs ahead, not from what earlier jobs waited", () => {
    // A burst just filled the lane: the jobs that started in the last hour waited 80 seconds.
    const ran = (seconds: number, where: string, slot?: string): Job =>
      done(
        { lane: "light", where, slot, submittedAt: 820, startedAt: 900, endedAt: 900 + seconds },
        seconds,
      );
    const logged = [
      ran(30, "local", "light"),
      ran(90, "host"),
      ran(100, "local"),
      done({ lane: "heavy", where: "host", startedAt: 900, endedAt: 1900 }, 1000),
    ];
    const running = [
      job({ lane: "light", where: "local", slot: "light" }),
      job({ lane: "light", where: "host" }),
      job({ lane: "light", where: "local" }),
      job({ lane: "heavy", where: "host" }),
    ];
    expect(expectedWait(logged, "light", 1000, 52, running)).toBe(1560);
    expect(expectedWait(logged, "light", 1000, 0, running)).toBe(0);
    expect(expectedWait(logged, "light", 1000, 3, [])).toBe(180);
    expect(expectedWait(logged, "light", 4501, 52, running)).toBeUndefined();
  });

  it("calls a job short after runs of 30 seconds or less and long after 15 minutes", () => {
    const logged = [
      done({ argv: ["quick"] }, 5),
      done({ argv: ["quick"] }, 30),
      done({ argv: ["quick"] }, 10),
      done({ argv: ["slow"] }, 1200),
    ];
    expect(classify(job({ argv: ["quick"] }), logged)).toEqual({ class: "short", estimate: 10 });
    expect(classify(job({ argv: ["slow"] }), logged)).toEqual({ class: "long", estimate: 1200 });
  });

  it("keeps command history when caller variables change outside a repository", () => {
    const logged = [done({ key: "first", env: { ROWS_N: "9000" } }, 10)];
    const next = job({ key: "second", env: { ROWS_N: "12000" } });
    expect(classify(next, logged)).toEqual({ class: "short", estimate: 10 });
  });

  it("estimates from the last five matching runs that actually started", () => {
    const logged = [
      ...[900, 900, 900, 1, 2, 3, 4, 5].map((s) => done({}, s)),
      done({ cwd: "/another" }, 1000),
      done({ attempts: [] }, 0),
    ];
    expect(classify(job(), logged)).toEqual({ class: "short", estimate: 3 });
  });

  it("takes the history of the same command in the repository's other worktrees", () => {
    const next = job({ key: "new", repo: "/r/.git", worktree: "/w/b", cwd: "/w/b/pkg", max: 1200 });
    const sibling = { key: "old", repo: "/r/.git", worktree: "/w/a", cwd: "/w/a/pkg" };
    expect(classify(next, [done(sibling, 12)])).toEqual({ class: "short", estimate: 12 });
    expect(classify(next, [done(sibling, 12), done({ cwd: next.cwd }, 60)])).toEqual({
      class: "normal",
      estimate: 60,
    });
    for (const other of [
      { repo: "/other/.git" },
      { repo: undefined },
      { cwd: "/w/a" },
      { argv: ["false"] },
    ])
      expect(classify(next, [done({ ...sibling, ...other }, 12)])).toEqual({ class: "normal" });
    const { repo: _, ...outside } = next;
    expect(classify(outside, [done({ ...sibling, repo: undefined }, 12)])).toEqual({
      class: "normal",
    });
  });

  it("keeps spaces inside arguments when matching a command's history", () => {
    const logged = [done({ key: "old", argv: ["node", "build project.mjs"] }, 1500)];
    const next = job({ argv: ["node", "build", "project.mjs"], max: 1200 });
    expect(classify(next, logged)).toEqual({ class: "normal" });
  });

  it("takes the history of the same first three words, or a raised limit, for a long job", () => {
    const logged = [done({ key: "old", argv: ["pnpm", "run", "audit", "--config", "a"] }, 1500)];
    const next = job({ key: "new", argv: ["pnpm", "run", "audit", "--config", "b"] });
    expect(classify(next, logged)).toEqual({ class: "long" });
    expect(classify(job({ key: "x", max: 3600 }), [])).toEqual({ class: "long" });
    expect(classify(job({ key: "x", max: 0 }), [])).toEqual({ class: "long" });
    expect(classify(job({ key: "x", max: 1200 }), [])).toEqual({ class: "normal" });
    expect(classify(job({ key: "x", max: 0, lane: "light" }), [])).toEqual({ class: "normal" });
  });

  it("knows dev servers and watchers, but not a test named dev", () => {
    expect(isServer(["pnpm", "dev"])).toBe(true);
    for (const prefix of [["nice"], ["pnpm", "exec"], ["env", "-u", "test"], ["timeout", "20"]]) {
      expect(isServer([...prefix, "bash", "-c", 'pnpm "$1"', "-t", "dev"])).toBe(true);
      expect(isServer([...prefix, "bash", "start.sh", "-t", "dev"])).toBe(true);
    }
    for (const prefix of [
      ["nice", "bash", "-t"],
      ["unshare", "-u", "bash"],
      ["env", "-u", "test", "unshare", "-C", "bash"],
      ["sudo", "-u", "test", "bash"],
      ["pnpm", "--filter", "./packages/jest", "exec", "bash"],
      ["pnpm", "--reporter", "silent", "--filter", "test", "exec", "bash"],
      ["pnpm", "--workspace-concurrency", "2", "--filter-prod", "test", "exec", "bash"],
      ["pnpm", "--store-dir", "foo", "-F", "test", "exec", "bash"],
      ["pnpm", "recursive", "-F", "test", "exec", "bash"],
      ["pnpm", "--dir", "./packages/jest", "exec", "bash"],
      ["pnpm", "--filter-prod", "mocha", "exec", "bash"],
      ["pnpm", "-F", "mocha", "exec", "bash"],
    ])
      expect(isServer([...prefix, "-c", 'pnpm "$1"', "-t", "dev"])).toBe(true);
    expect(isServer(["pnpm", "run", "dev:docs"])).toBe(true);
    expect(isServer(["vitest", "--watch"])).toBe(true);
    expect(isServer(["node", "node_modules/.bin/vite", "preview"])).toBe(true);
    expect(isServer(["pnpm", "build"])).toBe(false);
    expect(isServer(["vitest", "run", "-t", "dev handler"])).toBe(false);
    for (const runner of [["vitest"], ["pnpm", "exec", "--", "vitest"], ["vp", "test"]])
      expect(isServer([...runner, "test/bash", "-c", "vitest.config.ts", "-t", "dev"])).toBe(false);
    expect(isServer(["jest", "test/bash", "-c", "jest.config.ts", "-t", "dev"])).toBe(false);
    expect(isServer(["pnpm", "-r", "test", "test/bash", "-t", "dev"])).toBe(false);
    expect(isServer(["pnpm", "test:unit", "test/bash", "-t", "dev"])).toBe(false);
    expect(isServer(["pnpm", "--dir", "test/bash", "exec", "jest", "-t", "dev"])).toBe(false);
    expect(isServer(["pnpm", "--dir=./test/bash", "exec", "jest", "-t", "dev"])).toBe(false);
    expect(isServer(["env", "-u", "bash", "jest", "-t", "dev"])).toBe(false);
    expect(isServer(["jest", "test/bash", "-t", "dev"])).toBe(false);
    for (const extra of [["test/api"], ["--reporter", "spec"]])
      expect(isServer(["mocha", "test/bash", ...extra, "--grep", "dev"])).toBe(false);
    expect(isServer(["git", "commit", "-m", "start"])).toBe(false);
    expect(isServer(["git", "commit", "test/bash", "-m", "start"])).toBe(false);
    expect(isServer(["vitest", "--testNamePattern=routes/preview"])).toBe(false);
    expect(isServer(["vitest", "-t", "-g", "--watch"])).toBe(true);
    for (const argv of [
      ["npm", "start"],
      ["pnpm", "--filter", "docs", "start"],
      ["next", "start"],
    ])
      expect(isServer(argv)).toBe(true);
    // A bounded script in a file named start is a job like any other.
    for (const file of ["start", "./start", "/tmp/review/start"])
      expect(isServer(["bash", file])).toBe(false);
    expect(isServer(["timeout", "60", "scripts/start"])).toBe(false);
    expect(isServer(["bash", "-c", "start"])).toBe(true);
    expect(isServer(["bash", "-ec", "start"])).toBe(true);
  });

  it.each([
    "bash -e start",
    "bash -- start",
    "env /bin/bash -eo pipefail start",
    "vitest run tests/dev/",
  ])("queues %s", (command) => {
    expect(isServer(command.split(" "))).toBe(false);
  });
});

describe("one systemd scope per job", () => {
  const logOf = (m: Machine): Promise<string> => readFile(m.env.FAKE_LOG!, "utf8");

  it("runs the job in a scope under the slice, named fleetjobs-<pid>-<time>.scope", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_SLICE: "app-test-fleetjobs.slice" });
    const { exit } = await run(m, { argv: ["sh", "-c", "exit 3"] }).done;
    expect(exit).toBe(3);
    const log = await logOf(m);
    expect(log).toContain(
      "--user --scope --quiet --slice=app-test-fleetjobs.slice --collect echo $$",
    );
    expect(log).toMatch(
      new RegExp(
        `--user --scope --quiet --slice=app-test-fleetjobs.slice --unit=fleetjobs-${process.pid}-\\d+\\.scope -- sh -c exit 3`,
      ),
    );
  });

  it.each(["$", "$$"])(
    "keeps literal arguments when the scope probe prints %s",
    async (dollars) => {
      const m = await fakeMachine(dir, {}, { FAKE_DOLLARS: dollars });
      const { exit } = await run(m, { argv: ["true", "${NAME}", "$$"] }).done;
      expect(exit).toBe(0);
      const command = (await logOf(m)).split("\n").find((line) => line.includes("--unit="))!;
      expect(command).toContain("-- true ${NAME} $$");
      expect(command.includes("--expand-environment=no")).toBe(dollars === "$");
    },
  );

  it("binds the scope to the caller's, and raises the job's oom score with choom", async () => {
    const cgroup = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code-x.scope";
    const m = await fakeMachine(dir, { cgroup }, { T3CODE_THREAD_ID: "thread" });
    expect((await run(m, {}).done).exit).toBe(0);
    expect(await logOf(m)).toContain(`--slice=app-t3code-fleetjobs.slice --unit=`);
    expect(await logOf(m)).toContain(
      `-p BindsTo=app-t3code-x.scope -p After=app-t3code-x.scope -- ${m.choom} -n 1000 -- true`,
    );
  });

  it("uses fleetjobs.slice and leaves oom scores alone outside a wrapper host", async () => {
    const cgroup = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-x.scope";
    const m = await fakeMachine(dir, { cgroup });
    expect((await run(m, {}).done).exit).toBe(0);
    const log = await logOf(m);
    expect(log).toContain("--slice=fleetjobs.slice --unit=");
    expect(log).not.toContain("choom");
  });

  it("runs the job plain with FLEETJOBS_NO_SCOPE or without a user manager", async () => {
    const off = await fakeMachine(dir, {}, { FLEETJOBS_NO_SCOPE: "1" });
    expect((await run(off, { argv: ["sh", "-c", "exit 4"] }).done).exit).toBe(4);
    await expect(readFile(off.env.FAKE_LOG!)).rejects.toThrow();
    const none = await fakeMachine(join(dir, "b"), {}, { FAKE_NO_MANAGER: "1" });
    expect((await run(none, { argv: ["sh", "-c", "exit 5"] }).done).exit).toBe(5);
    expect(await logOf(none)).not.toContain("--unit=");
  });

  it("returns the exit of a job that crashed", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_NO_SCOPE: "1" });
    expect(await run(m, { argv: ["sh", "-c", "kill -SEGV $$"] }).done).toMatchObject({ exit: 139 });
  });
});

describe("the time limit", () => {
  it("stops a job after FLEETJOBS_MAX with TERM and exits 124 with a message", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_NO_SCOPE: "1" });
    const lines: string[] = [];
    const { exit } = await run(m, { argv: ["sleep", "30"], max: 0.2 }, lines).done;
    expect(exit).toBe(124);
    expect(lines.join("\n")).toContain("because FLEETJOBS_MAX is 0.2s");
  });

  it("names the recent pressure when a job reaches its limit on a busy machine", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_NO_SCOPE: "1" });
    const quiet: string[] = [];
    await run(m, { argv: ["sleep", "30"], max: 0.2 }, quiet).done;
    expect(quiet.join("\n")).toContain("if it hung, find out why.");
    expect(quiet.join("\n")).not.toContain("pressure");
    await writeFile(
      join(m.proc, "pressure/cpu"),
      "some avg10=12.00 avg60=80.00 avg300=93.41 total=0\n",
    );
    await writeFile(
      join(m.proc, "pressure/memory"),
      "some avg10=0.00 avg60=0.00 avg300=30.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=12.89 total=0\n",
    );
    const lines: string[] = [];
    expect((await run(m, { argv: ["sleep", "30"], max: 0.2 }, lines).done).exit).toBe(124);
    expect(lines.join("\n")).toContain(
      "This machine showed pressure lately (in the last 5 minutes tasks waited for a CPU 93% of the time, everything stalled for memory 12%), so the job may only have been slow: rerun it with FLEETJOBS_MAX=0.4.",
    );
  });

  it("kills with KILL a job that ignores TERM", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_NO_SCOPE: "1" });
    const stubborn = 'trap "" TERM; while true; do sleep 0.05; done';
    expect((await run(m, { argv: ["sh", "-c", stubborn], max: 0.2 }).done).exit).toBe(137);
  });

  it("stops the scope of a cancelled job, and of one at its limit", async () => {
    const m = await fakeMachine(dir);
    const running = run(m, { argv: ["sleep", "30"] });
    await sleep(100);
    running.stop();
    expect((await running.done).exit).toBe(130);
    expect((await run(m, { argv: ["sleep", "30"], max: 0.2 }).done).exit).toBe(124);
    expect(
      (await readFile(m.env.FAKE_LOG!, "utf8")).match(
        /--user kill --signal=SIGTERM fleetjobs-.*\.scope/g,
      ),
    ).toHaveLength(2);
  });

  it("keeps escalation alive when the scope query fails after child exit", async () => {
    const m = await fakeMachine(dir, {}, { FAKE_BUS_ERROR: "1" });
    const running = run(m, { argv: ["sleep", "30"] });
    await sleep(100);
    running.stop();
    expect((await running.done).exit).toBe(130);
    expect(await readFile(m.env.FAKE_LOG!, "utf8")).toContain("--signal=SIGKILL");
  });

  // The fake machine has no cgroup, so this needs the user manager of a real one.
  const manager =
    spawnSync(systemMachine("").systemdRun, ["--user", "--scope", "--quiet", "--collect", "true"])
      .status === 0;
  it.skipIf(!manager)(
    "leaves no process behind when a cancelled job started one outside its process group",
    async () => {
      const pidFile = join(dir, "pid");
      const m = { ...systemMachine(join(dir, "store")), killAfterMs: 2000 };
      const argv = ["sh", "-c", `setsid sleep 300 & echo $! > ${pidFile}; wait`];
      const running = run(m, { argv });
      await vi.waitFor(async () => expect(await readFile(pidFile, "utf8")).toMatch(/\d\n/), 5000);
      const pid = Number(await readFile(pidFile, "utf8"));
      running.stop();
      expect((await running.done).exit).toBe(130);
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    },
  );

  it("stops a job for good when asked, with the exit of a command stopped by Ctrl-C", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_NO_SCOPE: "1" });
    const running = run(m, { argv: ["sleep", "30"] });
    await sleep(50);
    running.stop();
    const { exit, attempts } = await running.done;
    expect({ exit, why: attempts[0]?.why }).toEqual({ exit: 130, why: "cancelled" });
  });
});

describe("a job killed for memory", () => {
  it("keeps the command's own exit when systemctl cannot start", async () => {
    const m = { ...(await fakeMachine(dir)), systemctl: join(dir, "missing") };
    expect((await run(m, { argv: ["sh", "-c", "exit 6"] }).done).exit).toBe(6);
  });

  const counted = 'n=$(cat count 2>/dev/null || echo 0); echo $((n + 1)) > count; [ "$n" -ge 1 ]';
  const state = (m: Machine, file: string, text: string): Promise<void> =>
    writeFile(join(m.env.FAKE_STATE!, file), text);

  it("is retried once when memory frees up, and the retry's scope is named -retry", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    await state(m, "MemoryPeak", String(1024 * 1024 * 1024));
    const lines: string[] = [];
    const active: boolean[] = [];
    const { exit, attempts } = await runLocal(
      job({ argv: ["sh", "-c", counted] }),
      m,
      (line) => lines.push(line),
      async (startedAt) => {
        active.push(startedAt !== undefined);
      },
    ).done;
    expect(active).toEqual([true, false, true, false]);
    expect(exit).toBe(0);
    expect(attempts.map((a) => [a.exit, a.why])).toEqual([
      [137, "oom"],
      [0, undefined],
    ]);
    const text = lines.join("\n");
    expect(text).toContain(
      "exit 137: Slimbook ran short of memory, and systemd-oomd or the kernel killed this job (peak 1024 MB)",
    );
    expect(text).toContain("retrying it once, as soon as 4 GB are free");
    expect(text).toContain("retrying now.");
    expect(await readFile(m.env.FAKE_LOG!, "utf8")).toMatch(
      /--unit=fleetjobs-\d+-\d+-retry\.scope/,
    );
    expect(await readdir(join(m.storeDir, "night")).catch(() => [])).toEqual([]);
  });

  it("ends a job started with FLEETJOBS_NIGHT_RUN at its first memory kill, outside the night queue", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "5", FLEETJOBS_NIGHT_RUN: "1" });
    await state(m, "Result", "oom-kill\n");
    const lines: string[] = [];
    const { exit, attempts } = await run(m, { argv: ["sh", "-c", "exit 1"], lane: "light" }, lines)
      .done;
    expect(exit).toBe(137);
    expect(attempts).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("Queued for tonight");
    expect(await readdir(join(m.storeDir, "night")).catch(() => [])).toEqual([]);
  });

  it("exits 137 when the retry is killed too, and waits in the night queue", async () => {
    const m = await fakeMachine(
      dir,
      {},
      { FLEETJOBS_OOM_WAIT: "5", FLEETJOBS_MAX: "60", SECRET: "no" },
    );
    await state(m, "Result", "oom-kill\n");
    await state(m, "Result-retry", "oom-kill\n");
    const lines: string[] = [];
    const { exit } = await run(m, { argv: ["sh", "-c", "exit 1"], lane: "light" }, lines).done;
    expect(exit).toBe(137);
    const [id] = await readdir(join(m.storeDir, "night"));
    expect(lines.join("\n")).toContain(`Queued for tonight as ${id}`);
    expect(lines.join("\n")).toContain("start it with FLEETJOBS_NIGHT_RUN=1");
    expect(lines.join("\n")).toContain("was killed for memory twice");
    const entry = JSON.parse(await readFile(join(m.storeDir, "night", id!, "entry.json"), "utf8"));
    expect(entry).toMatchObject({ state: "queued", lane: "light", argv: ["sh", "-c", "exit 1"] });
    expect(entry.env).toMatchObject({ FLEETJOBS_MAX: "60" });
    expect(entry.env).not.toHaveProperty("SECRET");
  });

  it("still exits 137 when the night queue cannot be written", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "0" });
    await state(m, "Result", "oom-kill\n");
    await state(m, "Result-retry", "oom-kill\n");
    await writeFile(join(m.storeDir, "night"), "");
    const lines: string[] = [];
    expect((await run(m, { argv: ["sh", "-c", "exit 1"] }, lines).done).exit).toBe(137);
    expect(lines.join("\n")).not.toContain("Queued for tonight");
  });

  it("queues it for the night when memory does not free up for a retry", async () => {
    const m = await fakeMachine(dir, { mem: 1 }, { FLEETJOBS_OOM_WAIT: "0" });
    await state(m, "Result", "oom-kill\n");
    const lines: string[] = [];
    expect((await run(m, { argv: ["sh", "-c", "exit 1"] }, lines).done).exit).toBe(137);
    expect(lines.join("\n")).toContain("memory did not free up in time.");
    expect(lines.join("\n")).toContain("memory did not free up for a retry");
    expect(await readdir(join(m.storeDir, "night"))).toHaveLength(1);
  });

  it.each([
    [21.5, 137],
    [21, 0],
  ])(
    "requires the peak without extra headroom outside a wrapper at %s GB used",
    async (used, exit) => {
      const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "0.2" });
      await state(m, "Result", "oom-kill\n");
      await state(m, "MemoryPeak", String(GB * 1024));
      await state(m, "ControlGroup", "/fleetjobs.slice\n");
      await fakeSlice(join(m.cgroup, "fleetjobs.slice"), 0, used);
      expect((await run(m, { argv: ["sh", "-c", counted] }).done).exit).toBe(exit);
    },
  );

  it("retries during a stall when memory is free", async () => {
    const m = await fakeMachine(dir, { memFull: 40 }, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    await state(m, "ControlGroup", "/agents\n");
    await fakeSlice(join(m.cgroup, "agents"), 40);
    expect((await run(m, { argv: ["sh", "-c", counted] }).done).exit).toBe(0);
    expect(await readdir(join(m.storeDir, "night")).catch(() => [])).toEqual([]);
  });

  it("waits while the slice stalls at the limit systemd-oomd kills at, though memory is free", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    await state(m, "ControlGroup", "/agents\n");
    await state(m, "ManagedOOMMemoryPressure", "kill\n");
    // 40% as systemd shows it.
    await state(m, "ManagedOOMMemoryPressureLimit", "1717986918\n");
    await fakeSlice(join(m.cgroup, "agents"), 57);
    const lines: string[] = [];
    const result = run(m, { argv: ["sh", "-c", counted] }, lines).done;
    await sleep(300);
    expect(lines.join("\n")).not.toContain("retrying now.");
    await fakeSlice(join(m.cgroup, "agents"), 39);
    expect((await result).exit).toBe(0);
    expect(lines.join("\n")).toContain("the retry passed.");
  });

  it("waits at the limit of oomd.conf when the slice sets none of its own", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    await state(m, "ControlGroup", "/agents\n");
    await state(m, "ManagedOOMMemoryPressure", "kill\n");
    // What systemd shows for a slice without ManagedOOMMemoryPressureLimit=.
    await state(m, "ManagedOOMMemoryPressureLimit", "0\n");
    await state(
      m,
      "oomctl",
      "Dry Run: no\nSwap Used Limit: 90.00%\nDefault Memory Pressure Limit: 60.00%\nDefault Memory Pressure Duration: 20s\n",
    );
    await fakeSlice(join(m.cgroup, "agents"), 71);
    const lines: string[] = [];
    const result = run(m, { argv: ["sh", "-c", counted] }, lines).done;
    await sleep(300);
    expect(lines.join("\n")).not.toContain("retrying now.");
    await fakeSlice(join(m.cgroup, "agents"), 59);
    expect((await result).exit).toBe(0);
    expect(lines.join("\n")).toContain("the retry passed.");
  });

  it("does not hold the retry when systemd-oomd does not report its default limit", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    await state(m, "ControlGroup", "/agents\n");
    await state(m, "ManagedOOMMemoryPressure", "kill\n");
    await state(m, "ManagedOOMMemoryPressureLimit", "0\n");
    await fakeSlice(join(m.cgroup, "agents"), 71);
    const lines: string[] = [];
    expect((await run(m, { argv: ["sh", "-c", counted] }, lines).done).exit).toBe(0);
    expect(lines.join("\n")).toContain("the retry passed.");
  });

  it("says how a retry ended that failed without a memory kill", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    const lines: string[] = [];
    const killed = "n=$(cat count 2>/dev/null || echo 0); echo $((n + 1)) > count; exit 137";
    const { exit, attempts } = await run(m, { argv: ["sh", "-c", killed] }, lines).done;
    expect(exit).toBe(137);
    expect(attempts.map((a) => a.why)).toEqual(["oom", undefined]);
    expect(lines.join("\n")).toContain("the retry exited 137, and nothing reports a memory kill");
    expect(await readdir(join(m.storeDir, "night")).catch(() => [])).toEqual([]);
  });

  it("waits while the host stalls for lack of memory, then retries", async () => {
    const m = await fakeMachine(dir, { mem: 3, memFull: 9 }, { FLEETJOBS_OOM_WAIT: "5" });
    await state(m, "Result", "oom-kill\n");
    const lines: string[] = [];
    const result = run(m, { argv: ["sh", "-c", counted], lane: "light" }, lines).done;
    await sleep(100);
    expect(lines.join("\n")).not.toContain("retrying now.");
    await fakeProc(m.proc, { mem: 3, memFull: 0 });
    expect((await result).exit).toBe(0);
  });

  it("recognises t3-oom-guard's marker, removes it, and does not queue a night run again", async () => {
    const m = await fakeMachine(dir, {}, { FLEETJOBS_NIGHT_RUN: "1", T3CODE_THREAD_ID: "thread" });
    const mark = `mkdir -p "${m.storeDir}/oom"; echo 2097152 > "${m.storeDir}/oom/$FAKE_UNIT"; exit 1`;
    const lines: string[] = [];
    const { exit } = await run(m, { argv: ["sh", "-c", mark] }, lines).done;
    expect(exit).toBe(137);
    expect(lines.join("\n")).toContain("t3-oom-guard killed this job (peak 2048 MB)");
    expect(lines.join("\n")).toContain(
      "FLEETJOBS_NIGHT_RUN is set, so it is not retried or queued for the night.",
    );
    expect(await readdir(join(m.storeDir, "oom"))).toEqual([]);
    expect(await readdir(join(m.storeDir, "night")).catch(() => [])).toEqual([]);
  });

  it("does not take a failing job for an out-of-memory kill", async () => {
    const m = await fakeMachine(dir);
    expect((await run(m, { argv: ["sh", "-c", "exit 2"] }).done).exit).toBe(2);
  });
});

describe("the night queue", () => {
  const night = (): string => join(dir, "night");

  it.each(["truncated", "invalid argv"])(
    "lists and runs the others when one entry is damaged (%s)",
    async (damage) => {
      await mkdir(join(night(), "0101-000000-1"), { recursive: true });
      await writeFile(
        join(night(), "0101-000000-1", "entry.json"),
        damage === "truncated"
          ? ""
          : JSON.stringify({
              id: "0101-000000-1",
              state: "queued",
              cwd: dir,
              argv: null,
              env: {},
              lane: "heavy",
              at: "today",
            }),
      );
      const id = await addNight(night(), job(), {});
      expect(await listNight(night())).toEqual([
        "0101-000000-1  damaged",
        expect.stringContaining(id),
      ]);
      expect(await runNight(night(), { env: {}, cli: ["true"] })).toBe(1);
    },
  );
  const base = (env: NodeJS.ProcessEnv = {}) => ({
    env: { HOME: dir, ...env },
    // A stand-in for the fj CLI: prints what a night run sees.
    cli: ["sh", "-c", 'echo "ran $FLEETJOBS_NIGHT_RUN $FOO $FLEETJOBS_MAX $PWD $@"', "fj"],
  });

  it("keeps a night exit when the temporary record cannot be written", async () => {
    const id = await addNight(night(), job(), {});
    const tmp = join(night(), id, `entry.json.${process.pid}`);
    const cli = ["sh", "-c", 'mkdir "$1" && exit 3', "fj", tmp];
    expect(await runNight(night(), { env: {}, cli })).toBe(1);
    expect((await showNight(night(), id))[0]).toContain("[done 3]");
    expect(await runNight(night(), base())).toBe(0);
  });

  it("continues after a night job cannot open its output", async () => {
    const id = await addNight(night(), job(), {});
    const first = "0101-000000-0";
    const record = JSON.parse(await readFile(join(night(), id, "entry.json"), "utf8"));
    await mkdir(join(night(), first));
    await writeFile(join(night(), first, "entry.json"), JSON.stringify({ ...record, id: first }));
    const ids = [first, id];
    const blocked = "0101-000000-1";
    await mkdir(join(night(), blocked));
    await writeFile(
      join(night(), blocked, "entry.json"),
      JSON.stringify({ ...record, id: blocked }),
    );
    await mkdir(join(night(), blocked, `entry.json.${process.pid}`));
    await mkdir(join(night(), first, "out"));
    expect(await runNight(night(), base())).toBe(2);
    expect((await showNight(night(), first))[0]).toContain("[done 127]");
    expect((await showNight(night(), blocked))[0]).toContain("[queued]");
    for (const [index, id] of ids.entries()) {
      const record = await readFile(join(night(), id, "entry.json"), "utf8");
      expect(JSON.parse(record)).toMatchObject({ state: "done", exit: index === 0 ? 127 : 0 });
    }
  });

  it("lists, accepts, rejects and shows jobs", async () => {
    const id = await addNight(night(), job({ argv: ["pnpm", "build"] }), {
      PATH: "/bin",
      FOO: "x",
      FLEETJOBS_MAX: "60",
      FLEETJOBS_TEST_TOKEN: "s3cret",
      T3CODE_THREAD_ID: "thread",
      T3CODE_HOME: "/t3",
    });
    const saved = JSON.parse(await readFile(join(night(), id, "entry.json"), "utf8"));
    // The thread names the wrapper host, whose slice and memory rules the night run needs too.
    expect(saved.env).toEqual({
      PATH: "/bin",
      FLEETJOBS_MAX: "60",
      T3CODE_THREAD_ID: "thread",
    });
    expect(await listNight(night())).toEqual([
      expect.stringMatching(new RegExp(`^${id}  queued +.* ${dir}: pnpm build$`)),
    ]);
    expect(await decideNight(night(), id, "reject")).toContain("rejected");
    expect(await showNight(night(), id)).toEqual([expect.stringMatching(/\[rejected\]$/)]);
    await decideNight(night(), id, "accept");
    expect((await showNight(night(), id))[0]).toMatch(/\[accepted\]$/);
    await expect(decideNight(night(), "nope", "accept")).rejects.toThrow("No night job nope");
  });

  it("shows the last 60 lines even when output ends without a newline", async () => {
    const id = await addNight(night(), job({}), {});
    const file = join(night(), id, "out");
    const lines = [...Array.from({ length: 58 }, (_, i) => String(i)), "", "終".repeat(6000)];
    for (const ending of ["", "\n"]) {
      await writeFile(file, `older\n${lines.join("\n")}${ending}`);
      expect((await showNight(night(), id)).slice(1)).toEqual(lines);
    }
  });

  it("runs queued and accepted jobs with FLEETJOBS_NIGHT_RUN and the kept environment, and skips the rest", async () => {
    const env = {
      PATH: process.env.PATH,
      FLEETJOBS_MAX: "77",
      FOO: "dropped",
      FLEETJOBS_NIGHT_RUN: "0",
    };
    const queued = await addNight(night(), job({ argv: ["pnpm", "build"] }), env);
    await sleep(1100); // ids carry the second
    const rejected = await addNight(night(), job({ argv: ["pnpm", "test"] }), env);
    await sleep(1100);
    const gone = await addNight(night(), job({ cwd: join(dir, "gone") }), env);
    await decideNight(night(), rejected, "reject");
    expect(await runNight(night(), base())).toBe(1);
    expect(await showNight(night(), queued)).toEqual([
      expect.stringMatching(/\[done 0\]$/),
      `ran 1  77 ${dir} pnpm build`,
    ]);
    expect((await showNight(night(), rejected))[0]).toMatch(/\[rejected\]$/);
    expect((await showNight(night(), gone))[0]).toMatch(/\[skipped\]$/);
    await expect(decideNight(night(), queued, "reject")).rejects.toThrow("is done already");
  });

  it("honours a rejection while an earlier job runs", async () => {
    let first: string;
    let next: string;
    try {
      vi.setSystemTime(new Date(2026, 0, 1, 1, 0, 0));
      first = await addNight(night(), job({}), {});
      vi.setSystemTime(Date.now() + 1000);
      next = await addNight(night(), job({}), {});
    } finally {
      vi.useRealTimers();
    }
    const cli = [
      process.execPath,
      "--input-type=module",
      "-e",
      `import { decideNight } from "${new URL("../src/night.ts", import.meta.url).href}";
       console.log(await decideNight(process.argv[1], process.argv[2], "reject"));`,
      night(),
      next,
    ];
    expect(await runNight(night(), { env: { HOME: dir }, cli })).toBe(1);
    expect((await showNight(night(), first))[1]).toContain(`${next} rejected`);
    expect((await showNight(night(), next))[0]).toMatch(/\[rejected\]$/);
  });

  it("runs a job only once when two night runs start together", async () => {
    const id = await addNight(night(), job({}), {});
    const counts = await Promise.all([runNight(night(), base()), runNight(night(), base())]);
    expect(counts.toSorted((a, b) => a - b)).toEqual([0, 1]);
    expect((await showNight(night(), id))[0]).toMatch(/\[done 0\]$/);
  });

  it("runs again a job whose night run was killed", async () => {
    const id = await addNight(night(), job({}), {});
    const killed = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import { runNight } from "${new URL("../src/night.ts", import.meta.url).href}";
       await runNight(process.argv[1], { env: { HOME: ${JSON.stringify(dir)} }, cli: ["sh", "-c", "sleep 5"] });`,
      night(),
    ]);
    await vi.waitFor(
      async () => expect((await showNight(night(), id))[0]).toMatch(/\[running\]$/),
      10_000,
    );
    await expect(decideNight(night(), id, "reject")).rejects.toThrow("is running already");
    killed.kill("SIGKILL");
    await once(killed, "exit");
    expect((await showNight(night(), id))[0]).toMatch(/\[queued\]$/);
    expect(await runNight(night(), base())).toBe(1);
    expect((await showNight(night(), id))[0]).toMatch(/\[done 0\]$/);
  });

  it("allows overlapping runs to forget the same expired rejection", async () => {
    const id = await addNight(night(), job({}), {});
    await decideNight(night(), id, "reject");
    await utimes(join(night(), id), 0, 0);
    expect(await Promise.all([runNight(night(), base()), runNight(night(), base())])).toEqual([
      0, 0,
    ]);
    expect(await listNight(night())).toEqual([]);
  });

  it("starts a light job with --light", async () => {
    const id = await addNight(night(), job({ argv: ["eslint"], lane: "light" }), {});
    await runNight(night(), base());
    expect((await showNight(night(), id))[1]).toBe(`ran 1   ${dir} --light eslint`);
  });
});

describe("the detached supervisor", () => {
  const home = (): string => join(dir, "home");

  beforeEach(async () => {
    process.env.FLEETJOBS_DIR = join(dir, "store");
    process.env.FLEETJOBS_NO_SCOPE = "1";
    // The supervisors read their config from $HOME.
    process.env.HOME_BEFORE_LOCAL_TEST = process.env.HOME;
    process.env.HOME = home();
    await mkdir(join(home(), ".config/fleetjobs"), { recursive: true });
  });

  afterEach(async () => {
    const live = (await status()).filter((j) => j.state !== "done");
    await Promise.all(live.map((j) => cancel(j.id)));
    process.env.HOME = process.env.HOME_BEFORE_LOCAL_TEST;
    delete process.env.HOME_BEFORE_LOCAL_TEST;
    delete process.env.FLEETJOBS_DIR;
    delete process.env.FLEETJOBS_NO_SCOPE;
  });

  const config = (local: object): Promise<void> =>
    writeFile(join(home(), ".config/fleetjobs/config.json"), JSON.stringify({ local }));

  it("holds jobs while the config gives no slot, and starts them when it does; a dev server never waits", async () => {
    await config({ heavy: 0, idle: 0 });
    const id = await submit(["sh", "-c", "exit 6"], { cwd: dir });
    const server = await submit(["sh", "-c", "exit 0", "dev"], { cwd: dir });
    expect(await wait(server)).toBe(0);
    await sleep(1200);
    expect((await status()).find((j) => j.id === id)?.state).toBe("queued");
    await config({ heavy: 2 });
    expect(await wait(id)).toBe(6);
  }, 15_000);

  it("does not start a job cancelled while waiting for the queue lock", async () => {
    await config({ heavy: 0, idle: 0 });
    const id = await submit(["sh", "-c", "echo ran > marker"], { cwd: dir, remote: "never" });
    const [queued] = await status();
    const pid = queued!.owner.pid;
    await withLock(async () => {
      await vi.waitFor(async () => {
        const files = await readdir(join(dir, "store"));
        expect(files.some((name) => name.startsWith(`queue.lock.${pid}.`))).toBe(true);
      }, 5000);
      // TERM acknowledges cancellation on stderr, so we can release the slot without a timing race.
      process.kill(pid, "SIGTERM");
      await vi.waitFor(async () => {
        expect(await readFile(join(jobDir(id), "stderr"), "utf8")).toContain("TERM");
      }, 5000);
      await config({ heavy: 1, idle: 0 });
    });
    expect(await wait(id)).toBe(130);
    const [done] = await status();
    expect(done?.attempts).toEqual([]);
    expect(done?.startedAt).toBeUndefined();
    expect(await readdir(dir)).not.toContain("marker");
  }, 15_000);

  it("records the git folder a linked worktree shares with its repository", async () => {
    const shared = join(dir, "main/.git");
    await mkdir(join(shared, "worktrees/linked"), { recursive: true });
    await writeFile(join(shared, "worktrees/linked/commondir"), "../..\n");
    await mkdir(join(dir, "linked/pkg"), { recursive: true });
    await writeFile(join(dir, "linked/.git"), `gitdir: ${shared}/worktrees/linked\n`);
    // The temporary folder may itself be inside a checkout.
    await mkdir(join(dir, "unlinked"));
    await writeFile(join(dir, "unlinked/.git"), "gitdir: ../missing\n");
    const repos = [];
    for (const cwd of ["main", "linked/pkg", "unlinked"]) {
      const id = await submit(["true"], { cwd: join(dir, cwd) });
      await wait(id);
      repos.push((await status()).find((j) => j.id === id)?.repo);
    }
    expect(repos).toEqual([await realpath(shared), await realpath(shared), undefined]);
  }, 15_000);

  it("starts one job during a memory stall and holds the next until the stall ends", async () => {
    const m = await fakeMachine(dir);
    const slice = join(dir, "agents");
    // The supervisor joins this to /sys/fs/cgroup.
    await writeFile(join(m.env.FAKE_STATE!, "ControlGroup"), `../../..${slice}\n`);
    await fakeSlice(slice, 30, 21.2);
    const path = process.env.PATH;
    Object.assign(process.env, m.env, { PATH: `${dir}:${path}` });
    delete process.env.FLEETJOBS_NO_SCOPE;
    try {
      const first = await submit(["sh", "-c", "while [ ! -e go ]; do sleep 0.1; done"], {
        cwd: dir,
      });
      const stateOf = async (id: string) => (await status()).find((j) => j.id === id)?.state;
      for (let i = 0; i < 50 && (await stateOf(first)) !== "running"; i++) await sleep(100);
      expect(await stateOf(first)).toBe("running");
      const second = await submit(["sh", "-c", "exit 6"], { cwd: dir });
      await sleep(1500);
      expect(await stateOf(second)).toBe("queued");
      expect(await readFile(join(dir, "store/jobs", second, "stderr"), "utf8")).toContain(
        "is waiting because memory is short here while another job runs",
      );
      await fakeSlice(slice, 2, 17.2);
      expect(await wait(second)).toBe(6);
      expect(await stateOf(first)).toBe("running");
      await writeFile(join(dir, "go"), "");
      expect(await wait(first)).toBe(0);
    } finally {
      process.env.PATH = path;
      delete process.env.FAKE_LOG;
      delete process.env.FAKE_STATE;
    }
  }, 20_000);

  const held = (lock: string): boolean => spawnSync("flock", ["-n", lock, "true"]).status !== 0;

  /** Another agent's work on the shared resource, outside the queue, until `release()`. */
  async function holdLock(lock: string): Promise<{ release: () => Promise<void> }> {
    const holder = spawn(
      "flock",
      [lock, "sh", "-c", "while [ ! -e release ]; do sleep 0.1; done"],
      { cwd: dir, stdio: "ignore" },
    );
    const exited = once(holder, "exit");
    for (let i = 0; i < 50 && !held(lock); i++) await sleep(100);
    return {
      release: async () => {
        await writeFile(join(dir, "release"), "");
        await exited;
      },
    };
  }

  it("waits for a lock inside its slot when the lock blocks, and gives the slot back when the lock fails fast", async () => {
    await config({ heavy: 1, idle: 0, light: 0, lightExtra: 0 });
    const lock = join(dir, "vm.lock");
    const stateOf = async (id: string) => (await status()).find((j) => j.id === id)?.state;
    const holder = await holdLock(lock);
    const failFast = ["flock", "-n", "-E", "69", lock, "sh", "-c", "exit 0"];
    let busy: string;
    try {
      expect(held(lock)).toBe(true);
      const blocking = await submit(["flock", lock, "true"], { cwd: dir });
      for (let i = 0; i < 50 && (await stateOf(blocking)) !== "running"; i++) await sleep(100);
      const behind = await submit(["sh", "-c", "exit 6"], { cwd: dir });
      await sleep(1500);
      expect(await stateOf(blocking)).toBe("running");
      expect(await stateOf(behind)).toBe("queued");
      await cancel(blocking);
      expect(await wait(behind)).toBe(6);

      busy = await submit(failFast, { cwd: dir });
      expect(await wait(busy)).toBe(69);
      expect(await wait(await submit(["sh", "-c", "exit 7"], { cwd: dir }))).toBe(7);
    } finally {
      await holder.release();
    }
    const free = await submit(failFast, { cwd: dir });
    expect(free).not.toBe(busy);
    expect(await wait(free)).toBe(0);
  }, 30_000);

  it.each(["docs/content/guide/agents.md", "skills/fleetjobs/SKILL.md"])(
    "the shared lock example in %s returns the command's failure, and tries again only while the lock is busy",
    async (file) => {
      const root = fileURLToPath(new URL("..", import.meta.url));
      const block = /```sh\n(\s*until fj flock[^`]*)```/.exec(
        await readFile(join(root, file), "utf8"),
      );
      const lock = join(dir, "vm.lock");
      const example = block![1]!
        .replace("/run/lock/emulator.lock", lock)
        .replace("sleep 30", "sleep 0.2");
      expect(example).toContain(lock);
      expect(example).toContain("sleep 0.2");
      await writeFile(
        join(dir, "fj"),
        `#!/bin/sh\nexec "${process.execPath}" "${root}src/cli.ts" "$@"\n`,
      );
      await writeFile(join(dir, "measure.sh"), "#!/bin/sh\n[ -e fail ] && exit 42\ntouch ran\n");
      await chmod(join(dir, "fj"), 0o755);
      await chmod(join(dir, "measure.sh"), 0o755);
      const run = () => {
        const shell = spawn("sh", ["-c", example], {
          cwd: dir,
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
          stdio: "ignore",
        });
        const code = once(shell, "exit").then(([exit]) => exit as number | null);
        return { shell, code };
      };

      await writeFile(join(dir, "fail"), "");
      expect(await run().code).toBe(42);
      await rm(join(dir, "fail"));

      const holder = await holdLock(lock);
      const waiting = run();
      try {
        const busy = async () => (await status()).filter((j) => j.exit === 69).length;
        for (let i = 0; i < 100 && (await busy()) < 2; i++) await sleep(100);
        expect(await busy()).toBeGreaterThanOrEqual(2);
        await holder.release();
        expect(await waiting.code).toBe(0);
        expect(await readdir(dir)).toContain("ran");
      } finally {
        await holder.release();
        waiting.shell.kill();
        await waiting.code;
      }
    },
    60_000,
  );
});
