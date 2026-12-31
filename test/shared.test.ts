import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { testJob } from "./job.ts";
import { settle } from "./settle.ts";
import { cancel, status, submit, wait } from "../src/index.ts";
import { isServer, readLocalConfig, runLocal, type Machine } from "../src/local.ts";
import { readRemoteConfig } from "../src/remote.ts";
import type { Job } from "../src/schema.ts";
import {
  abandonIfIdle,
  addWaiter,
  checkSlot,
  endJob,
  ensureStore,
  jobDir,
  loggedSince,
  markSubmitted,
  pruneJobs,
  readIfPresent,
  readJob,
  self,
  setKey,
  watched,
  withLock,
  writeJob,
} from "../src/store.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-shared-"));
  process.env.FLEETJOBS_DIR = join(dir, "store");
});

afterEach(async () => {
  delete process.env.FLEETJOBS_DIR;
  await settle(join(dir, "store"));
  await rm(dir, { recursive: true, force: true });
});

function job(patch: Partial<Job> = {}): Job {
  return { ...testJob(dir, { endedAt: 100, exit: 0 }), ...patch };
}

describe("config reloads", () => {
  it("probes only the first address configured for a host name", async () => {
    const file = join(dir, "config.json");
    const hosts = [
      { name: "box", address: "first" },
      { name: "box", address: "second" },
    ];
    await writeFile(file, JSON.stringify({ hosts }));
    expect((await readRemoteConfig(file)).hosts).toMatchObject([hosts[0]]);
  });

  it("keeps closed slots and hosts when a read fails, but uses defaults for a missing file", async () => {
    const file = join(dir, "config.json");
    const warnings: string[] = [];
    const warn = (message: string): void => void warnings.push(message);
    await writeFile(file, '{"local":{"heavy":0,"idle":0},"hosts":[{"name":"a","address":"a"}]}');
    expect((await readRemoteConfig(file, warn)).hosts).toHaveLength(1);
    await rm(file);
    await mkdir(file);
    for (let tick = 0; tick < 3; tick++) {
      expect(await readLocalConfig(file, warn)).toMatchObject({ heavy: 0, idle: 0 });
      expect((await readRemoteConfig(file, warn)).hosts).toHaveLength(1);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("last good copy");
    await rm(file, { recursive: true });
    expect((await readLocalConfig(file, warn)).heavy).toBe(2);
    expect(warnings).toHaveLength(1);
    await mkdir(file);
    expect((await readRemoteConfig(file, warn)).hosts).toEqual([]);
    expect((await readLocalConfig(file, warn)).heavy).toBe(2);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("using the defaults");
    await rm(file, { recursive: true });
    await writeFile(file, '{"local":{"heavy":1}}');
    expect((await readLocalConfig(file, warn)).heavy).toBe(1);
  });

  it("keeps the last good config, or the defaults, and reports each error once", async () => {
    const file = join(dir, "config.json");
    const warnings: string[] = [];
    const warn = (message: string): void => void warnings.push(message);
    await writeFile(file, '{"local": {"heavy": 4}, "hosts": [{"name": "a", "address": "a"}');
    expect(await readLocalConfig(file, warn)).toEqual({
      heavy: 2,
      idle: 1,
      light: 1,
      lightExtra: 1,
    });
    expect((await readRemoteConfig(file, warn)).hosts).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("using the defaults");

    await writeFile(
      file,
      JSON.stringify({ local: { heavy: 4 }, hosts: [{ name: "a", address: "a" }] }),
    );
    expect((await readLocalConfig(file, warn)).heavy).toBe(4);
    expect((await readRemoteConfig(file, warn)).never).toEqual([]);
    await writeFile(file, '{"local": {"heavy": 4}, "hos');
    for (let tick = 0; tick < 3; tick++) {
      expect((await readLocalConfig(file, warn)).heavy).toBe(4);
      expect((await readRemoteConfig(file, warn)).hosts).toHaveLength(1);
    }
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("last good copy");
  });
});

it("keeps the other waiter in this process when an output sink throws", async () => {
  const { id } = job();
  await mkdir(jobDir(id), { recursive: true });
  await writeJob(job());
  await writeFile(join(jobDir(id), "stdout"), "one line");
  await writeFile(join(jobDir(id), "stderr"), "");
  const stop = await addWaiter(id);
  const output = {
    stdout() {
      throw new Error("sink closed");
    },
    stderr() {},
  };
  await expect(wait(id, { output })).rejects.toThrow("sink closed");
  expect(await watched(id)).toBe(true);
  await stop();
  expect(await watched(id)).toBe(false);
});

it("keeps live and recent folders when supervisors prune together", async () => {
  const now = Date.now() / 1000;
  const old = now - 2 * 86400;
  await ensureStore();
  for (const id of ["live", "recent", "done", "missing"]) await mkdir(jobDir(id));
  await writeJob(job({ id: "done" }));
  await writeJob(job({ id: "recent" }));
  try {
    await writeJob(job({ id: "live", state: "running", owner: self() }));
    for (const id of ["live", "done", "missing"]) await utimes(jobDir(id), old, old);
    await Promise.all([pruneJobs(now), pruneJobs(now)]);
    expect((await readdir(join(dir, "store/jobs"))).sort()).toEqual(["live", "recent"]);
  } finally {
    // settle() waits for each owner to exit, including this test process.
    await rm(jobDir("live"), { recursive: true, force: true });
  }
});

describe("the log", () => {
  it("keeps the first result after an unfinished append", async () => {
    await ensureStore();
    await mkdir(jobDir("next"));
    await writeFile(join(dir, "store/log/jobs.jsonl"), "{");
    await endJob(job({ id: "next", endedAt: Date.now() / 1000 }));
    expect((await status()).map((j) => j.id)).toEqual(["next"]);
  });

  it("skips a torn line", async () => {
    await ensureStore();
    const good = JSON.stringify(job({ id: "a", endedAt: 50 }));
    const torn = JSON.stringify(job({ id: "b" })).slice(0, 40);
    await writeFile(
      join(dir, "store/log/jobs.jsonl"),
      `${good}\n${torn}\n${JSON.stringify(job({ id: "c", endedAt: 60 }))}\n`,
    );
    expect((await loggedSince(0)).map((j) => j.id)).toEqual(["a", "c"]);
  });
});

describe("a job record cut short by a power loss", () => {
  it("hides no other job and leaves with the old ones", async () => {
    await ensureStore();
    await mkdir(jobDir("cut"), { recursive: true });
    await writeFile(join(jobDir("cut"), "job.json"), "");
    await setKey("cut", "cut");
    expect(await status()).toEqual([]);
    await utimes(jobDir("cut"), 1, 1);
    await pruneJobs(Date.now() / 1000);
    expect(await readdir(join(dir, "store/jobs"))).toEqual([]);
  });
});

describe("a job killed for memory that is a dev server", () => {
  it("is not retried and not queued for the night", async () => {
    const store = join(dir, "store");
    await mkdir(join(dir, "proc/pressure"), { recursive: true });
    await mkdir(join(dir, "proc/self"), { recursive: true });
    await writeFile(join(dir, "proc/meminfo"), `MemAvailable: ${16 * 1024 * 1024} kB\n`);
    await writeFile(join(dir, "proc/self/cgroup"), "0::/user.slice/session-1.scope\n");
    // A systemd-run that names the unit in FAKE_UNIT and runs what follows `--`.
    const systemdRun = join(dir, "systemd-run");
    await writeFile(
      systemdRun,
      `#!/bin/sh
for a; do
  [ "$a" = -- ] && found=1
  case "$a" in --unit=*) export FAKE_UNIT="\${a#--unit=}" ;; esac
done
[ -z "$found" ] && exit 0
while [ "$1" != -- ]; do shift; done
shift
exec "$@"
`,
      { mode: 0o755 },
    );
    const systemctl = join(dir, "systemctl");
    await writeFile(systemctl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const machine: Machine = {
      proc: join(dir, "proc"),
      cgroup: join(dir, "cgroup"),
      systemdRun,
      systemctl,
      oomctl: "oomctl",
      choom: undefined,
      configFile: join(dir, "config.json"),
      storeDir: store,
      env: { PATH: process.env.PATH, T3CODE_THREAD_ID: "thread" },
      uid: 1000,
      killAfterMs: 200,
      pollMs: 10,
    };
    const mark = `mkdir -p "${store}/oom"; echo 1024 > "${store}/oom/$FAKE_UNIT"; exit 1`;
    const argv = ["sh", "-c", mark, "dev"];
    expect(isServer(argv)).toBe(true);
    const result = await runLocal(job({ argv, state: "queued" }), machine, () => {}).done;
    expect(result.exit).toBe(137);
    expect(result.attempts).toHaveLength(1);
    await expect(readdir(join(store, "night"))).rejects.toThrow();
  });
});

describe("the queue lock", () => {
  it("checks the queue when a shared wait has a nonnumeric timestamp", async () => {
    await ensureStore();
    const local = job({ remote: "never", state: "queued" });
    const snapshot = { now: String(Date.now()), waits: { [local.id]: "busy" } };
    await writeFile(join(dir, "store/queue.waits"), JSON.stringify(snapshot));
    expect(await checkSlot(local, 10_000, async () => undefined)).toBeUndefined();
  });

  it("lets one of many waiters take it from a dead holder", async () => {
    await ensureStore();
    // A pid above the kernel's maximum names no process.
    await writeFile(join(dir, "store/queue.lock"), "4194305 1");
    let inside = 0;
    let overlaps = 0;
    await Promise.all(
      Array.from({ length: 30 }, () =>
        withLock(async () => {
          if (++inside > 1) overlaps++;
          await sleep(5);
          inside--;
        }),
      ),
    );
    expect(overlaps).toBe(0);
  });

  it("removes the files that killed waiters left, and keeps a live or new one", async () => {
    await ensureStore();
    const old = Date.now() / 1000 - 3600;
    const { pid, start } = self();
    const files = {
      "queue.lock.4194305.aaaaaa": "4194305 1",
      "queue.lock.4194306.bbbbbb": "4194306 1",
      [`queue.lock.${pid}.cccccc`]: `${pid} ${start}`,
    };
    for (const [name, text] of Object.entries(files))
      await writeFile(join(dir, "store", name), text);
    for (const name of ["queue.lock.4194305.aaaaaa", `queue.lock.${pid}.cccccc`])
      await utimes(join(dir, "store", name), old, old);
    await pruneJobs(Date.now() / 1000);
    const left = (await readdir(join(dir, "store"))).filter((name) =>
      name.startsWith("queue.lock."),
    );
    expect(left.sort()).toEqual(["queue.lock.4194306.bbbbbb", `queue.lock.${pid}.cccccc`].sort());
  });

  it("takes the lock from a dead holder whose clearer died too", async () => {
    await ensureStore();
    // Pids above the kernel's maximum name no process.
    await writeFile(join(dir, "store/queue.lock"), "4194305 1");
    await writeFile(join(dir, "store/queue.lock.clearing-4194305-1"), "4194306 1");
    const gaveUp = Symbol("gave up");
    const result = await Promise.race([
      withLock(async () => "locked"),
      sleep(2000).then(() => gaveUp),
    ]);
    expect(result).toBe("locked");
  });
});

describe("queued jobs", () => {
  const home = (): string => join(dir, "home");
  const config = (local: object): Promise<void> =>
    writeFile(join(home(), ".config/fleetjobs/config.json"), JSON.stringify({ local }));
  const before = { HOME: process.env.HOME };

  beforeEach(async () => {
    process.env.FLEETJOBS_NO_SCOPE = "1";
    process.env.HOME = home();
    await mkdir(join(home(), ".config/fleetjobs"), { recursive: true });
    await config({ heavy: 0, idle: 0 });
  });

  afterEach(async () => {
    const live = (await status()).filter((j) => j.state !== "done");
    await Promise.all(live.map((j) => cancel(j.id)));
    process.env.HOME = before.HOME;
    delete process.env.FLEETJOBS_NO_SCOPE;
    delete process.env.FLEETJOBS_ABANDON;
    delete process.env.LC_FLEETJOBS_TEST;
  });

  it("starts a submitted dev server at once, with the environment of the call", async () => {
    // A name the job's record leaves out, so only the inherited environment carries it.
    process.env.LC_FLEETJOBS_TEST = "dev.example";
    const id = await submit(["sh", "-c", 'echo "$LC_FLEETJOBS_TEST"', "dev"], { cwd: dir });
    // No slot is open here, so a job that queued would never end.
    expect(await wait(id)).toBe(0);
    const read = (name: string): Promise<string> =>
      readFile(join(dir, "store/jobs", id, name), "utf8");
    expect(await read("stdout")).toBe("dev.example\n");
    expect(await read("stderr")).toContain("run outside the queue");
  }, 10_000);

  it("rejects a failed supervisor start and lets the caller retry", async () => {
    const cwd = join(dir, "missing");
    const options = { cwd, lane: "light" } as const;
    await expect(submit(["true"], options)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(dir, "store/keys"))).toEqual([]);
    await mkdir(cwd);
    expect(await wait(await submit(["true"], options))).toBe(0);
  }, 10_000);

  it("follows directory symlinks before traversing a parent", async () => {
    await mkdir(join(dir, "real", "child"), { recursive: true });
    await symlink(join(dir, "real", "child"), join(dir, "link"));
    const id = await submit(["test", "-d", "child"], { cwd: `${dir}/link/..`, lane: "light" });
    expect(await wait(id)).toBe(0);
  }, 10_000);

  it("resolves a relative working directory once, before starting the supervisor", async () => {
    const id = await submit(["test", "-f", "settle.ts"], { cwd: "test", lane: "light" });
    expect(await wait(id)).toBe(0);
  }, 10_000);

  it("keeps a waiting job when a host in the config has no name yet", async () => {
    const id = await submit(["sh", "-c", "exit 3"], { cwd: dir });
    const file = join(home(), ".config/fleetjobs/config.json");
    await writeFile(file, JSON.stringify({ local: { heavy: 0 }, hosts: [{ address: "x" }] }));
    await sleep(1500);
    await config({});
    expect(await wait(id)).toBe(3);
  }, 10_000);

  it("names the job in the line it prints while it waits", async () => {
    const id = await submit(["sh", "-c", "exit 0"], { cwd: dir });
    await sleep(1500);
    const stderr = await readFile(join(dir, "store/jobs", id, "stderr"), "utf8");
    expect(stderr).toContain(`job ${id} is waiting`);
    expect(stderr).toContain(`fj wait ${id}`);
  }, 10_000);

  it("shares local wait reasons and drops them when a job leaves", async () => {
    const ids = [];
    for (let i = 0; i < 5; i++)
      ids.push(await submit(["true", String(i)], { cwd: dir, remote: "never" }));
    const last = ids.at(-1)!;
    const file = join(dir, "store/queue.waits");
    await expect.poll(() => readIfPresent(file), { timeout: 5000 }).toContain(last);

    const local = job({ id: last, remote: "never", state: "queued" });
    const check = async () => undefined;
    expect(await checkSlot(local, 10_000, check)).toEqual(expect.any(String));
    expect(await checkSlot(local, 0, check)).toBeUndefined();
    expect(await checkSlot({ ...local, remote: "auto" }, 10_000, check)).toBeUndefined();
    expect(await checkSlot({ ...local, id: "new" }, 10_000, check)).toBeUndefined();

    await Promise.all(ids.map((id) => cancel(id)));
    expect(await withLock(() => readIfPresent(file))).toBeUndefined();
  }, 20_000);

  it("starts a queued job as soon as the one before it ends, not at its next tick", async () => {
    await config({ heavy: 1, idle: 0, light: 0, lightExtra: 0 });
    const stop = join(dir, "stop");
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      await rm(stop, { force: true });
      const options = { cwd: dir, lane: "heavy" } as const;
      const holder = await submit(
        ["sh", "-c", `while [ ! -e ${stop} ]; do sleep 0.02; done`],
        options,
      );
      while ((await readJob(holder))?.state !== "running") await sleep(20);
      const next = await submit(["sh", "-c", "exit 0", String(i)], options);
      // Past its first look, so the next one is a tick away.
      await sleep(700);
      await writeFile(stop, "");
      await wait(holder);
      await wait(next);
      gaps.push((await readJob(next))!.startedAt! - (await readJob(holder))!.endedAt!);
    }
    const median = gaps.toSorted((a, b) => a - b)[gaps.length / 2]!;
    // A job that sleeps to its tick starts about 250 ms after the slot frees.
    expect(median).toBeLessThan(0.15);
  }, 30_000);

  it("leaves the queue with exit 75 when nobody waits for it, and not while someone does", async () => {
    process.env.FLEETJOBS_ABANDON = "1";
    const watched = await submit(["sh", "-c", "exit 0", "a"], { cwd: dir, blocking: true });
    const following = wait(watched);
    const dropped = await submit(["sh", "-c", "exit 0", "b"], { cwd: dir, blocking: true });
    const submitted = await submit(["sh", "-c", "exit 0", "c"], { cwd: dir });
    await sleep(2500);
    const states = Object.fromEntries((await status()).map((j) => [j.id, j.state]));
    expect(states).toMatchObject({ [watched]: "queued", [dropped]: "done", [submitted]: "queued" });
    expect(await wait(dropped)).toBe(75);
    await config({ heavy: 2 });
    expect(await following).toBe(0);
  }, 15_000);

  it("keeps the submission store while the caller changes stores", async () => {
    await config({ heavy: 1 });
    const pending = submit(["true"], { cwd: dir });
    process.env.FLEETJOBS_DIR = join(dir, "other");
    let id: string;
    try {
      id = await pending;
    } finally {
      process.env.FLEETJOBS_DIR = join(dir, "store");
    }
    expect(await wait(id)).toBe(0);
  });

  it("follows an equal call, and runs one that sets another value in a variable", async () => {
    await config({ heavy: 2 });
    const argv = ["sh", "-c", 'sleep 0.3; echo "$ROWS_N"'];
    process.env.ROWS_N = "9000";
    const firstCall = submit(argv, { cwd: dir });
    const equalCall = submit(argv, { cwd: dir });
    process.env.ROWS_N = "12000";
    const secondCall = submit(argv, { cwd: dir });
    delete process.env.ROWS_N;
    const [first, equal, second] = await Promise.all([firstCall, equalCall, secondCall]);
    expect(equal).toBe(first);
    expect(second).not.toBe(first);
    await Promise.all([wait(first), wait(second)]);
    expect(await readFile(join(jobDir(first), "stdout"), "utf8")).toBe("9000\n");
    expect(await readFile(join(jobDir(second), "stdout"), "utf8")).toBe("12000\n");
  });

  it("keeps a submitted job that nobody waits for until it runs", async () => {
    process.env.FLEETJOBS_ABANDON = "0.2";
    const submitted = await submit(["sh", "-c", "exit 3"], { cwd: dir });
    // Long enough to come back for the next job before it is given up.
    process.env.FLEETJOBS_ABANDON = "1";
    const killed = await submit(["sh", "-c", "exit 4"], { cwd: dir, blocking: true });
    // The caller comes back with `fj submit` after its `fj <cmd>` was killed.
    expect(await submit(["sh", "-c", "exit 4"], { cwd: dir })).toBe(killed);
    await sleep(2500);
    const states = Object.fromEntries((await status()).map((j) => [j.id, j.state]));
    expect(states).toEqual({ [submitted]: "queued", [killed]: "queued" });
    await config({ heavy: 2 });
    expect(await Promise.all([wait(submitted), wait(killed)])).toEqual([3, 4]);
  }, 15_000);

  it("keeps a job when a waiter arrives while expiration waits for the lock", async () => {
    const queued = job({ blocking: true, state: "queued" });
    await ensureStore();
    const { expired, stop } = await withLock(async () => {
      const expired = abandonIfIdle(queued, 600, {});
      return { expired, stop: await addWaiter(queued.id) };
    });
    try {
      expect(await expired).toBe("watched");
    } finally {
      await stop();
    }
  });

  it("honors a submission holding the queue lock when a blocking job expires", async () => {
    const queued = job({ blocking: true, state: "queued" });
    await ensureStore();
    await mkdir(jobDir(queued.id));
    await setKey(queued.key, queued.id);
    let expired: ReturnType<typeof abandonIfIdle>;
    await withLock(async () => {
      expired = abandonIfIdle(queued, 600, {});
      await markSubmitted(queued.id);
    });
    expect(await expired!).toBe(false);
    const day = 24 * 3600;
    const env = { FLEETJOBS_ABANDON: String(2 * day) };
    expect(await abandonIfIdle(queued, day - 1, env)).toBe(false);
    expect(await abandonIfIdle(queued, day, env)).toBe(true);
  });

  it("gives up a blocking job after 10 minutes and a submitted one after a day", async () => {
    await ensureStore();
    const blocking = job({ blocking: true });
    expect(await abandonIfIdle(blocking, 599, {})).toBe(false);
    expect(await abandonIfIdle(blocking, 600, {})).toBe(true);
    const day = 24 * 3600;
    expect(await abandonIfIdle(job(), day - 1, { FLEETJOBS_ABANDON: "1" })).toBe(false);
    expect(await abandonIfIdle(job(), day, {})).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps a job when it cannot check who is waiting",
    async () => {
      process.env.FLEETJOBS_ABANDON = "1";
      const id = await submit(["true"], { cwd: dir, blocking: true });
      const folder = join(jobDir(id), "waiters");
      // The client can add and remove its marker, but the supervisor cannot list the folder.
      await mkdir(folder, { mode: 0o300 });
      try {
        const following = wait(id);
        await sleep(2200);
        await config({ heavy: 2 });
        expect(await following).toBe(0);
        const stderr = await readFile(join(jobDir(id), "stderr"), "utf8");
        expect(stderr.match(/EACCES/g)).toHaveLength(1);
      } finally {
        await chmod(folder, 0o700);
      }
    },
    15_000,
  );
});
