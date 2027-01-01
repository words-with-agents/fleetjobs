import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { cancel, status, submit, wait } from "../src/index.ts";
import { readJob, withLock } from "../src/store.ts";
import {
  localOnly,
  readTrust,
  recordConfirmation,
  recordRemote,
  rerunClass,
  trustKey,
} from "../src/trust.ts";
import { settle } from "./settle.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-trust-"));
  process.env.FLEETJOBS_DIR = join(dir, "store");
  await mkdir(process.env.FLEETJOBS_DIR, { recursive: true });
});

afterEach(async () => {
  delete process.env.FLEETJOBS_DIR;
  await rm(dir, { recursive: true, force: true });
});

const DAY = 24 * 3600;
const clean = { remotePass: 0, remoteFail: 0, disagreements: 0 };
const fail = { exit: 1, environment: false, roll: 0.5, idle: true };

describe("the key", () => {
  it("joins the root commit and the first three words of the command", () => {
    expect(trustKey("abc", ["pnpm", "test", "run", "test/a.test.ts"])).toBe("abc pnpm test run");
    expect(trustKey("abc", ["make"])).toBe("abc make");
  });

  it("drops corepack and pnpm exec, so tools run through them keep separate entries", () => {
    expect(trustKey("abc", ["corepack", "pnpm", "exec", "knip"])).toBe("abc knip");
    expect(trustKey("abc", ["pnpm", "exec", "vp", "test", "run"])).toBe("abc vp test run");
    expect(trustKey("abc", ["corepack", "pnpm", "run", "build"])).toBe("abc pnpm run build");
  });
});

describe("which remote results run here again", () => {
  it("confirms a failure that shows an environment error", () => {
    expect(rerunClass(clean, { ...fail, environment: true })).toBe("confirm");
  });

  it("lets a plain failure stand while the entry is clean, or missing", () => {
    expect(rerunClass(clean, fail)).toBeUndefined();
    expect(rerunClass(undefined, fail)).toBeUndefined();
  });

  it("confirms every failure of a command that disagreed before", () => {
    expect(rerunClass({ ...clean, disagreements: 1 }, fail)).toBe("confirm");
  });

  it("samples a pass when the roll is under 2% and this machine is idle", () => {
    const pass = { exit: 0, environment: false, roll: 0.01, idle: true };
    expect(rerunClass(clean, pass)).toBe("sample");
    expect(rerunClass(clean, { ...pass, roll: 0.02 })).toBeUndefined();
    expect(rerunClass(clean, { ...pass, idle: false })).toBeUndefined();
  });
});

describe("the table", () => {
  it("counts results while the queue lock is held", async () => {
    await withLock(() => recordRemote("test", 0));
    expect((await readTrust()).test?.remotePass).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)("never replaces a table it cannot read", async () => {
    const file = join(dir, "store", "trust.json");
    await recordConfirmation("old", ["old"], { exit: 1, environment: false }, 0, 1000);
    const before = await readFile(file, "utf8");
    await chmod(file, 0o200);
    await expect(recordRemote("new", 0)).rejects.toMatchObject({ code: "EACCES" });
    await chmod(file, 0o600);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  const a = ["vp", "test", "run", "a.test.ts"];
  const b = ["vp", "test", "run", "b.test.ts"];

  it("keeps only the command that failed on the host and passed here, for a day", async () => {
    await recordRemote("k", 1);
    expect(await recordConfirmation("k", a, { exit: 1, environment: false }, 0, 1000)).toBe(true);
    const entry = (await readTrust()).k!;
    expect(entry).toEqual({
      remotePass: 0,
      remoteFail: 1,
      disagreements: 1,
      localOnlyCommands: { [JSON.stringify(a)]: 1000 + DAY },
    });
    expect(localOnly(entry, a, 1000 + DAY - 1)).toBe(true);
    expect(localOnly(entry, a, 1000 + DAY)).toBe(false);
    expect(localOnly(entry, b, 1000)).toBe(false);
    // The full suite's text is also the entry's key, and must not stand for every file.
    await recordConfirmation("k", a.slice(0, 3), { exit: 1, environment: false }, 0, 1000);
    expect(localOnly((await readTrust()).k, b, 1000)).toBe(false);
  });

  it("distinguishes a path containing a space from two arguments", async () => {
    const path = ["vp", "test", "run", "a b.test.ts"];
    await recordConfirmation("k", path, { exit: 1, environment: false }, 0, 1000);
    const entry = (await readTrust()).k!;
    expect(localOnly(entry, path, 1000)).toBe(true);
    expect(localOnly(entry, ["vp", "test", "run", "a", "b.test.ts"], 1000)).toBe(false);
  });

  it("keeps every command of the entry here after a host passed what failed here", async () => {
    expect(await recordConfirmation("k", a, { exit: 0, environment: false }, 1, 1000)).toBe(true);
    const entry = (await readTrust()).k!;
    expect(localOnly(entry, b, 1000 + DAY - 1)).toBe(true);
    expect(localOnly(entry, b, 1000 + DAY)).toBe(false);
  });

  it("forgets commands whose day is over when it records another", async () => {
    await recordConfirmation("k", a, { exit: 1, environment: false }, 0, 1000);
    await recordConfirmation("k", b, { exit: 1, environment: false }, 0, 1000 + DAY);
    expect((await readTrust()).k!.localOnlyCommands).toEqual({
      [JSON.stringify(b)]: 1000 + 2 * DAY,
    });
  });

  it("records no disagreement when the local rerun fails too", async () => {
    expect(await recordConfirmation("k", ["a"], { exit: 1, environment: false }, 2, 1000)).toBe(
      false,
    );
    expect((await readTrust()).k).toBeUndefined();
  });

  it("keeps a command the host could not run here for a day, although it failed here too", async () => {
    expect(await recordConfirmation("k", a, { exit: 206, environment: true }, 1, 1000)).toBe(true);
    const entry = (await readTrust()).k!;
    expect(entry).toMatchObject({ disagreements: 0 });
    expect(localOnly(entry, a, 1000 + DAY - 1)).toBe(true);
    expect(localOnly(entry, b, 1000)).toBe(false);
  });

  it("loses no count when updates run at once", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => recordRemote("k", i % 2)));
    expect((await readTrust()).k).toEqual({ remotePass: 10, remoteFail: 10, disagreements: 0 });
  });
});

describe("a job with a host", () => {
  const repo = (): string => join(dir, "repo");
  const home = (): string => join(dir, "home");
  let before: string | undefined;

  beforeEach(async () => {
    process.env.FLEETJOBS_HOST_MIN_DISK_GB = "0";
    process.env.FLEETJOBS_HOST_MIN_MEM_GB = "0";
    process.env.FLEETJOBS_HOST_MAX_OTHERS = "101";
    process.env.FLEETJOBS_NO_SCOPE = "1";
    before = process.env.HOME;
    process.env.HOME = home();
    await mkdir(join(repo(), "src"), { recursive: true });
    await writeFile(join(repo(), "src", "a.txt"), "source\n");
    const git = (...args: string[]): void =>
      void execFileSync("git", ["-C", repo(), ...args], { stdio: "ignore" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "root", "--allow-empty");
    await mkdir(join(dir, "hosts", "h1", "overflow"), { recursive: true });
    await writeFile(join(dir, "hosts", "h1", "overflow", "ENABLED"), "");
    await mkdir(join(home(), ".config/fleetjobs"), { recursive: true });
    // With speed 1000 the host finishes any job first.
    await writeFile(
      join(home(), ".config/fleetjobs/config.json"),
      JSON.stringify({
        local: {},
        hosts: [{ name: "h1", address: join(dir, "hosts", "h1"), slots: 1, speed: 1000 }],
      }),
    );
  });

  afterEach(async () => {
    await Promise.all((await status()).filter((j) => j.state !== "done").map((j) => cancel(j.id)));
    await settle(join(dir, "store"));
    process.env.HOME = before;
    for (const name of ["HOST_MIN_DISK_GB", "HOST_MIN_MEM_GB", "HOST_MAX_OTHERS", "NO_SCOPE"])
      delete process.env[`FLEETJOBS_${name}`];
  });

  const rootCommit = (): string =>
    execFileSync("git", ["-C", repo(), "rev-list", "--max-parents=0", "HEAD"]).toString().trim();

  it("keeps the job local when it cannot read the trust table", async () => {
    await mkdir(join(dir, "store", "trust.json"));
    const id = await submit(["sh", "-c", "exit 7"], { cwd: repo(), remote: "any" });
    const stderr: Uint8Array[] = [];
    const output = { stdout: () => {}, stderr: (chunk: Uint8Array) => stderr.push(chunk) };
    expect(await wait(id, { output })).toBe(7);
    expect((await readJob(id))?.attempts.map((a) => a.where)).toEqual(["local"]);
    expect(Buffer.concat(stderr).toString()).toContain("trust.json");
  }, 30_000);

  it("confirms a host failure if the table becomes unreadable during the run", async () => {
    // The test host shares the store's filesystem, but only the local checkout has .git.
    await writeFile(
      join(repo(), "run.sh"),
      `test -d .git && exit 0\nmkdir "${join(dir, "store", "trust.json")}"\nexit 9\n`,
    );
    const id = await submit(["sh", "run.sh"], { cwd: repo(), remote: "any" });
    expect(await wait(id)).toBe(0);
    expect((await readJob(id))?.attempts.map((a) => a.where)).toEqual(["h1", "local"]);
  }, 30_000);

  it("keeps a host kill final after a disagreement", async () => {
    const argv = ["sh", "-c", "test -d .git || kill -KILL $$"];
    const key = trustKey(rootCommit(), argv);
    await writeFile(
      join(dir, "store", "trust.json"),
      JSON.stringify({ [key]: { ...clean, disagreements: 1 } }),
    );
    const id = await submit(argv, { cwd: repo(), remote: "any" });
    expect(await wait(id)).toBe(137);
    expect((await readJob(id))?.attempts.map((a) => a.where)).toEqual(["h1"]);
  }, 30_000);

  it("keeps a host timeout final after a disagreement", async () => {
    const argv = ["sh", "-c", "test -d .git || exec sleep 30"];
    const key = trustKey(rootCommit(), argv);
    await writeFile(
      join(dir, "store", "trust.json"),
      JSON.stringify({ [key]: { ...clean, disagreements: 1 } }),
    );
    const previous = process.env.FLEETJOBS_MAX;
    process.env.FLEETJOBS_MAX = "1";
    try {
      const id = await submit(argv, { cwd: repo(), remote: "any" });
      expect(await wait(id)).toBe(124);
      expect((await readJob(id))?.attempts).toMatchObject([{ where: "h1", why: "timeout" }]);
    } finally {
      if (previous === undefined) delete process.env.FLEETJOBS_MAX;
      else process.env.FLEETJOBS_MAX = previous;
    }
  }, 30_000);

  it("runs a plain failure once, and a confirmed disagreement keeps the next run here", async () => {
    const plain = await submit(["sh", "-c", "exit 5"], { cwd: repo(), remote: "any" });
    expect(await wait(plain)).toBe(5);
    expect((await readJob(plain))?.attempts.map((a) => a.where)).toEqual(["h1"]);

    // The host lacks git metadata, the local rerun passes: the two disagree.
    const argv = ["sh", "-c", "git status --short >/dev/null || exit 9; echo here"];
    const first = await submit(argv, { cwd: repo(), remote: "any" });
    expect(await wait(first)).toBe(0);
    expect((await readJob(first))?.attempts.map((a) => a.where)).toEqual(["h1", "local"]);
    const key = trustKey(rootCommit(), argv);
    const entry = (await readTrust())[key]!;
    expect(entry).toMatchObject({ remoteFail: 1, disagreements: 1 });
    expect(JSON.parse(await readFile(join(dir, "store", "trust.json"), "utf8"))[key]).toEqual(
      entry,
    );

    const second = await submit(argv, { cwd: repo(), remote: "any" });
    expect(await wait(second)).toBe(0);
    expect((await readJob(second))?.attempts.map((a) => a.where)).toEqual(["local"]);
  }, 30_000);
});
