import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { testJob } from "./job.ts";
import { settle } from "./settle.ts";
import { cancel, status, submit, wait } from "../src/index.ts";
import type { Job } from "../src/schema.ts";
import { alive, ensureStore, jobDir, readJob, self, live, signalOrphan } from "../src/store.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-"));
  process.env.FLEETJOBS_DIR = join(dir, "store");
});

afterEach(async () => {
  const live = (await status()).filter((job) => job.state !== "done");
  await Promise.all(live.map((job) => cancel(job.id)));
  delete process.env.FLEETJOBS_DIR;
  await settle(join(dir, "store"));
  await rm(dir, { recursive: true, force: true });
});

function fj(args: string[]): {
  child: ChildProcess;
  done: Promise<{ code: number; stdout: string; stderr: string }>;
} {
  const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env: process.env });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk));
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code, signal) =>
      resolve({ code: code ?? (signal === "SIGTERM" ? 143 : -1), stdout, stderr }),
    ),
  );
  return { child, done };
}

async function jobIds(): Promise<string[]> {
  return readdir(join(dir, "store", "jobs")).catch(() => []);
}

async function jobStderr(): Promise<string> {
  const [job] = await status();
  return job === undefined ? "" : readFile(join(dir, "store", "jobs", job.id, "stderr"), "utf8");
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await check()); i++) await sleep(50);
}

it.each([
  ["--format", "bogus", "true"],
  ["submit", "--max-chars", "invalid", "true"],
])("rejects invalid output options before queueing %s %s %s", async (...args) => {
  const { code } = await fj(args).done;
  expect(await jobIds()).toEqual([]);
  expect(code).toBe(2);
});

it.each([
  ["list", "one"],
  ["run", "one"],
  ["accept", "one", "two"],
  ["reject", "one", "two"],
  ["show", "one", "two"],
])("leaves the queue alone when night %s gets extra ids", async (...args) => {
  const folder = join(dir, "store", "night", "one");
  await mkdir(folder, { recursive: true });
  const entry = JSON.stringify({
    id: "one",
    state: "queued",
    argv: ["true"],
    cwd: join(dir, "gone"),
  });
  const file = join(folder, "entry.json");
  await writeFile(file, entry);
  const { code } = await fj(["night", ...args]).done;
  expect(await readFile(file, "utf8")).toBe(entry);
  expect(code).toBe(2);
});

it("reads the value of a format flag before the command", async () => {
  const { code, stdout } = await fj(["--format", "json", "status"]).done;
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual({ schema: "fleetjobs/status@1", jobs: [] });
});

it.each([
  ["run", []],
  ["submit", ["submit"]],
] as const)("keeps the job's flags out of %s diagnostics", async (_, prefix) => {
  const { code, stderr } = await fj([
    ...prefix,
    "--light",
    "--format",
    "text",
    "fj-test-no-such-command",
    "--json",
  ]).done;
  expect(code).toBe(127);
  expect(stderr).toContain("fj-test-no-such-command: command not found");
});

it("queues a light job whose limit is longer than 20 minutes, or none, in the heavy lane", async () => {
  const lane = async (max: string, argv: string[]) => {
    process.env.FLEETJOBS_MAX = max;
    try {
      const { code, stdout, stderr } = await fj(["submit", "--light", ...argv]).done;
      expect(code).toBe(0);
      return { lane: (await readJob(stdout.trim()))!.lane, stderr };
    } finally {
      delete process.env.FLEETJOBS_MAX;
    }
  };
  expect(await lane("1200", ["true", "a"])).toEqual({ lane: "light", stderr: "" });
  const long = await lane("5400", ["true", "b"]);
  expect(long.lane).toBe("heavy");
  expect(long.stderr).toContain("FLEETJOBS_MAX=5400 lets this job run for more than 20 minutes");
  expect((await lane("0", ["true", "c"])).lane).toBe("heavy");
});

it("runs a job whose limit is longer than a timer can wait", async () => {
  process.env.FLEETJOBS_MAX = "9999999";
  try {
    const id = await submit(["sh", "-c", "sleep 0.3"], { cwd: dir });
    expect(await wait(id)).toBe(0);
  } finally {
    delete process.env.FLEETJOBS_MAX;
  }
});

it("runs a command and returns its exit code, stdout and stderr apart", async () => {
  const { code, stdout, stderr } = await fj(["sh", "-c", "echo out; echo err >&2; exit 3"]).done;
  expect({ code, stdout, stderr }).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
});

it("warns that a file redirected to stdin does not reach the job", async () => {
  await writeFile(join(dir, "input"), "rules\n");
  const result = spawnSync(
    "sh",
    ["-c", `"$1" "$2" --light sh -c 'cat; echo done' < input`, "sh", process.execPath, cli],
    { cwd: dir, env: process.env, encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("done\n");
  expect(result.stderr).toContain("fleetjobs: stdin is not passed to the job");
});

it("leaves every record in the caller's stdin pipe for the shell loop", () => {
  const result = spawnSync(
    "sh",
    [
      "-c",
      `printf 'one\ntwo\nthree\n' | while IFS= read -r line; do
        "$1" "$2" submit --light true >/dev/null || exit "$?"
        printf '%s\n' "$line"
      done`,
      "sh",
      process.execPath,
      cli,
    ],
    { cwd: dir, env: process.env, encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("one\ntwo\nthree\n");
  expect(result.stderr).toBe("");
});

it("keeps stderr quiet when a short command exits with 124 on its own", async () => {
  expect((await fj(["sh", "-c", "exit 124"]).done).code).toBe(124);
  expect(await jobStderr()).toBe("");
});

it("records the command's result after a transient timing write failure", async () => {
  const job: Job = {
    ...testJob(dir),
    id: "timing",
    key: "timing",
    argv: ["sh", "-c", "exit 7", "watch"],
    remote: "never",
    submittedAt: Date.now() / 1000,
    owner: self(),
  };
  await ensureStore();
  await mkdir(jobDir(job.id));
  const injectFailure = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    let failed = false;
    fs.rename = async (from, to) => {
      if (to.endsWith('/job.json')) {
        const record = JSON.parse(readFileSync(from));
        if (record.commandStartedAt !== undefined) {
          failed = true;
          writeFileSync('timing-failed', 'yes');
          throw Object.assign(new Error('transient write failure'), { code: 'EIO' });
        }
        if (failed && record.state === 'running') writeFileSync('timing-cleared', 'yes');
      }
      await rename(from, to);
    };
    syncBuiltinESMExports();
  `;
  const supervisor = fileURLToPath(new URL("../src/supervisor.ts", import.meta.url));
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(injectFailure)}`,
      supervisor,
      JSON.stringify(job),
    ],
    { cwd: dir, env: { ...process.env, FLEETJOBS_NO_SCOPE: "1" }, stdio: "ignore", timeout: 5000 },
  );
  expect(await readFile(join(dir, "timing-failed"), "utf8")).toBe("yes");
  expect(await readJob(job.id)).toMatchObject({ state: "done", exit: 7 });
  expect(await readFile(join(dir, "timing-cleared"), "utf8")).toBe("yes");
  expect(child.status).toBe(0);
});

it("returns the exit code to wait after the submitting client was killed with TERM", async () => {
  const client = fj(["sh", "-c", "sleep 1; exit 7"]);
  await until(async () => (await status()).length === 1);
  client.child.kill("SIGTERM");
  expect((await client.done).code).toBe(143);
  const [id] = await jobIds();
  const [job] = await status();
  expect(job?.state).not.toBe("done");
  expect(await wait(id!)).toBe(7);
});

it("runs an absolute executable with a restricted PATH", async () => {
  const path = process.env.PATH;
  process.env.PATH = dir;
  try {
    const id = await submit(
      [process.execPath, "-e", "process.exit(process.env.PATH === process.argv[1] ? 7 : 1)", dir],
      { cwd: dir },
    );
    expect(await wait(id)).toBe(7);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
});

it("keeps the job when the client's whole process tree is killed with TERM", async () => {
  const client = fj(["sh", "-c", "sleep 1; exit 7"]);
  await until(async () => (await status()).length === 1);
  const parents = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
    .stdout.trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [client.child.pid!];
  for (const pid of tree)
    for (const [child, parent] of parents) if (parent === pid) tree.push(child!);
  for (const pid of tree) process.kill(pid, "SIGTERM");
  expect((await client.done).code).toBe(143);
  const [id] = await jobIds();
  expect(await wait(id!)).toBe(7);
});

it("makes one record for two equal concurrent calls", async () => {
  const [a, b] = await Promise.all([
    fj(["submit", "sleep", "2"]).done,
    fj(["submit", "sleep", "2"]).done,
  ]);
  expect(a.code).toBe(0);
  expect(a.stdout).toBe(b.stdout);
  expect(await jobIds()).toEqual([a.stdout.trim()]);
  expect(await submit(["sleep", "2"], { cwd: dir })).toBe(a.stdout.trim());
});

it("returns from submit in under a second", async () => {
  const started = performance.now();
  const { code, stdout } = await fj(["submit", "sleep", "5"]).done;
  expect(code).toBe(0);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(stdout).toMatch(/^[0-9a-f]{10}\n$/);
});

it("cancels the job when the client gets Ctrl-C", async () => {
  const client = fj(["sh", "-c", "sleep 30"]);
  await until(async () => (await status()).some((job) => job.state === "running"));
  client.child.kill("SIGINT");
  expect((await client.done).code).toBe(130);
  const [id] = await jobIds();
  expect(await wait(id!)).toBe(130);
});

it("says that the job was stopped from outside when its supervisor gets TERM, not when it is cancelled", async () => {
  const stopped = await submit(["sleep", "30"], { cwd: dir, lane: "light" });
  process.kill((await readJob(stopped))!.owner.pid, "SIGTERM");
  expect(await wait(stopped)).toBe(130);
  expect(await readFile(join(jobDir(stopped), "stderr"), "utf8")).toContain(
    "was stopped from outside",
  );
  const cancelled = await submit(["sleep", "31"], { cwd: dir, lane: "light" });
  await cancel(cancelled);
  expect(await wait(cancelled)).toBe(130);
  expect(await readFile(join(jobDir(cancelled), "stderr"), "utf8")).toBe("");
});

it("says how long a queued job waited, and how much of its limit a job that timed out used", async () => {
  const home = join(dir, "home");
  const config = join(home, ".config/fleetjobs/config.json");
  await mkdir(join(home, ".config/fleetjobs"), { recursive: true });
  await writeFile(config, JSON.stringify({ local: { heavy: 0, idle: 0 } }));
  const previousHome = process.env.HOME;
  Object.assign(process.env, { HOME: home, FLEETJOBS_NO_SCOPE: "1", FLEETJOBS_MAX: "2" });
  try {
    const client = fj(["sh", "-c", "sleep 30"]);
    await until(async () => (await jobStderr()).includes("is waiting because"));
    expect(await jobStderr()).toContain("is waiting because");
    await writeFile(config, JSON.stringify({ local: { heavy: 2 } }));
    const { code } = await client.done;
    expect(code).toBe(124);
    const stderr = await jobStderr();
    expect(stderr).toMatch(/started after (?:\d+m)?\d+s in queue, limit 2s/);
    expect(stderr).toMatch(/done in (?:\d+m)?\d+s of 2s \(\d+%\)/);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete process.env.FLEETJOBS_NO_SCOPE;
    delete process.env.FLEETJOBS_MAX;
  }
}, 20_000);

it("says again why a queued job waits, with the jobs of its lane ahead of it", async () => {
  const home = join(dir, "home");
  await mkdir(join(home, ".config/fleetjobs"), { recursive: true });
  await writeFile(
    join(home, ".config/fleetjobs/config.json"),
    JSON.stringify({ local: { heavy: 0, idle: 0 } }),
  );
  const previousHome = process.env.HOME;
  Object.assign(process.env, { HOME: home, FLEETJOBS_NO_SCOPE: "1", FLEETJOBS_WAIT_REPEAT: "1" });
  try {
    const first = await submit(["sh", "-c", "exit 0"], { cwd: dir, lane: "heavy" });
    const stderr = (id: string): Promise<string> =>
      readFile(join(jobDir(id), "stderr"), "utf8").catch(() => "");
    await until(async () => (await stderr(first)).includes("is waiting because"));
    const second = await submit(["sh", "-c", "exit 1"], { cwd: dir, lane: "heavy" });
    await until(async () => (await stderr(second)).includes("still waits after"));
    expect(await stderr(second)).toMatch(
      /is waiting because the local slots are full, behind 1 other heavy job\./,
    );
    expect(await stderr(second)).toMatch(
      /still waits after \d+s because the local slots are full, behind 1 other heavy job\./,
    );
    expect(await stderr(first)).not.toContain("behind");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete process.env.FLEETJOBS_NO_SCOPE;
    delete process.env.FLEETJOBS_WAIT_REPEAT;
  }
}, 20_000);

it("records in the job log how long the job waited for each reason", async () => {
  const home = join(dir, "home");
  const config = join(home, ".config/fleetjobs/config.json");
  await mkdir(join(home, ".config/fleetjobs"), { recursive: true });
  await writeFile(config, JSON.stringify({ local: { heavy: 0, idle: 0 } }));
  const previousHome = process.env.HOME;
  Object.assign(process.env, { HOME: home, FLEETJOBS_NO_SCOPE: "1" });
  try {
    const client = fj(["sh", "-c", "exit 0"]);
    await until(async () => (await jobStderr()).includes("is waiting because"));
    await sleep(1200);
    await writeFile(config, JSON.stringify({ local: { heavy: 2 } }));
    expect((await client.done).code).toBe(0);
    // The client can return before the supervisor has written the log.
    const read = (): Promise<string> =>
      readFile(join(dir, "store", "log", "jobs.jsonl"), "utf8").catch(() => "");
    await until(async () => (await read()) !== "");
    const { waits } = JSON.parse((await read()).trim()) as Job;
    expect(Object.keys(waits ?? {})).toEqual(["the local slots are full"]);
    expect(waits!["the local slots are full"]).toBeGreaterThanOrEqual(1);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete process.env.FLEETJOBS_NO_SCOPE;
  }
}, 20_000);

/** Submits `script` and kills its supervisor once the command runs. */
async function orphan(script: string): Promise<{ argv: string[]; job: Job }> {
  const argv = ["sh", "-c", `echo x >> ran; ${script}`];
  const id = await submit(argv, { cwd: dir, remote: "never" });
  await until(async () => (await ran()) !== "" && (await readJob(id))?.command !== undefined);
  const job = (await readJob(id))!;
  process.kill(job.owner.pid, "SIGKILL");
  await until(async () => !alive(job.owner));
  return { argv, job };
}
const ran = (): Promise<string> => readFile(join(dir, "ran"), "utf8").catch(() => "");

it("publishes the command after a failed write before losing its supervisor", async () => {
  const hook = join(dir, "fail-command.mjs");
  await writeFile(
    hook,
    `import fs from "node:fs/promises";
     import { syncBuiltinESMExports } from "node:module";
     const write = fs.writeFile;
     fs.writeFile = async (path, data, ...args) => {
       if (typeof data === "string" && data.includes('"command":{')) {
         fs.writeFile = write;
         syncBuiltinESMExports();
         await write("failed", "once");
         throw new Error("failed command write");
       }
       return write(path, data, ...args);
     };
     syncBuiltinESMExports();`,
  );
  vi.stubEnv("NODE_OPTIONS", `${process.env.NODE_OPTIONS ?? ""} --import="${hook}"`);
  try {
    const { argv, job } = await orphan("exec sleep 30");
    expect(await readFile(join(dir, "failed"), "utf8")).toBe("once");
    expect(await submit(argv, { cwd: dir, remote: "never" })).toBe(job.id);
    await cancel(job.id);
  } finally {
    vi.unstubAllEnvs();
  }
}, 20_000);

it("follows a command whose supervisor was killed instead of starting it again", async () => {
  const { argv, job } = await orphan("exec sleep 30");
  expect(await submit(argv, { cwd: dir, remote: "never" })).toBe(job.id);
  const waiter = fj(["wait", job.id]);
  await sleep(500);

  const cancelled = await fj(["cancel", job.id]).done;
  expect(cancelled).toMatchObject({ code: 0, stderr: expect.stringContaining("is stopped now") });
  expect(alive(job.command!)).toBe(false);
  const { code, stderr } = await waiter.done;
  expect(code).toBe(1);
  expect(stderr).toContain("its result will be lost");
  expect(await ran()).toBe("x\n");
}, 20_000);

it("stops a command without a supervisor at its time limit", async () => {
  process.env.FLEETJOBS_MAX = "3";
  try {
    const { job } = await orphan("exec sleep 30");
    await until(async () => (await status()).length === 0);
    expect(alive(job.command!)).toBe(false);
    expect(Date.now() / 1000 - job.commandStartedAt!).toBeGreaterThan(3);
  } finally {
    delete process.env.FLEETJOBS_MAX;
  }
}, 20_000);

it("keeps a group whose leader exited until the last child stops", async () => {
  process.env.FLEETJOBS_NO_SCOPE = "1";
  try {
    const { job } = await orphan('(trap "" TERM; touch ready; exec sleep 30) & wait');
    await until(async () => (await readdir(dir)).includes("ready"));
    signalOrphan(job, "SIGTERM");
    await until(async () => !alive(job.command!));
    expect(alive(job.command!)).toBe(false);
    expect(live({ ...job, id: "another" })).toBe(false);
    expect(live(job)).toBe(true);
    signalOrphan(job, "SIGKILL");
    await until(async () => !live(job));
    expect(live(job)).toBe(false);
  } finally {
    delete process.env.FLEETJOBS_NO_SCOPE;
  }
}, 20_000);

it("stops an overdue command when the same job is submitted", async () => {
  process.env.FLEETJOBS_MAX = "2";
  try {
    const { argv, job } = await orphan("exec sleep 30");
    await sleep(2100);
    expect(await submit(argv, { cwd: dir, remote: "never" })).toBe(job.id);
    await until(async () => !alive(job.command!));
    expect(alive(job.command!)).toBe(false);
  } finally {
    delete process.env.FLEETJOBS_MAX;
  }
}, 20_000);

it("keeps a scope after its leader exits and escalates the whole scope", async () => {
  const path = process.env.PATH;
  const unit = "fleetjobs-test.scope";
  const job = { ...testJob(dir), command: { pid: 99999999, start: 1, scope: unit } };
  await writeFile(
    join(dir, "systemctl"),
    `#!/bin/sh
if [ "$2" = is-active ]; then
  [ -f "${dir}/killed" ] && exit 4
  exit 0
fi
echo "$@" >> "${dir}/signals"
if [ "$3" = --signal=SIGKILL ]; then touch "${dir}/killed"; fi
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${dir}:${path}`;
  try {
    signalOrphan(job, "SIGTERM");
    expect(live(job)).toBe(true);
    signalOrphan(job, "SIGKILL");
    expect(live(job)).toBe(false);
    expect(await readFile(join(dir, "signals"), "utf8")).toBe(
      `--user kill --signal=SIGTERM ${unit}\n--user kill --signal=SIGKILL ${unit}\n`,
    );
  } finally {
    process.env.PATH = path;
  }
});
