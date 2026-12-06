import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { cancel, status, submit, wait } from "../src/index.ts";
import { readJob } from "../src/store.ts";
import {
  LOCAL_ONLY_SECONDS,
  localOnly,
  readTrust,
  recordConfirmation,
  recordRemote,
  rerunClass,
  trustKey,
} from "../src/trust.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-trust-"));
  process.env.HEAVY_DIR = join(dir, "store");
  await mkdir(process.env.HEAVY_DIR, { recursive: true });
});

afterEach(async () => {
  delete process.env.HEAVY_DIR;
  await rm(dir, { recursive: true, force: true });
});

const clean = { remotePass: 0, remoteFail: 0, disagreements: 0 };
const fail = { exit: 1, environment: false, roll: 0.5, idle: true };

describe("the key", () => {
  it("joins the root commit and the first three words of the command", () => {
    expect(trustKey("abc", ["pnpm", "test", "run", "test/a.test.ts"])).toBe("abc pnpm test run");
    expect(trustKey("abc", ["make"])).toBe("abc make");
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
  it("counts a disagreement and keeps the command here for a day", async () => {
    await recordRemote("k", 1);
    expect(await recordConfirmation("k", 1, 0, 1000)).toBe(true);
    const entry = (await readTrust()).k!;
    expect(entry).toEqual({
      remotePass: 0,
      remoteFail: 1,
      disagreements: 1,
      localOnlyUntil: 1000 + LOCAL_ONLY_SECONDS,
    });
    expect(localOnly(entry, 1000 + LOCAL_ONLY_SECONDS - 1)).toBe(true);
    expect(localOnly(entry, 1000 + LOCAL_ONLY_SECONDS)).toBe(false);
  });

  it("records no disagreement when the local rerun fails too", async () => {
    expect(await recordConfirmation("k", 1, 2, 1000)).toBe(false);
    expect((await readTrust()).k).toBeUndefined();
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
    process.env.HEAVY_HOST_MIN_DISK_GB = "0";
    process.env.HEAVY_HOST_MIN_MEM_GB = "0";
    process.env.HEAVY_HOST_MAX_OTHERS = "101";
    process.env.HEAVY_NO_SCOPE = "1";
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
    process.env.HOME = before;
    for (const name of ["HOST_MIN_DISK_GB", "HOST_MIN_MEM_GB", "HOST_MAX_OTHERS", "NO_SCOPE"])
      delete process.env[`HEAVY_${name}`];
  });

  const rootCommit = (): string =>
    execFileSync("git", ["-C", repo(), "rev-list", "--max-parents=0", "HEAD"]).toString().trim();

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
