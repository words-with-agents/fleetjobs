import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { testJob } from "./job.ts";
import { cancel, status, submit, wait } from "../src/index.ts";
import { callerEnv, eligibility, hostStates, runRemote, type RemoteConfig } from "../src/remote.ts";
import type { Host, Job, Mirror, Transport } from "../src/schema.ts";
import { resultFilter } from "../src/report.ts";
import { readJob } from "../src/store.ts";
import { localTransport, sshTransport } from "../src/transport.ts";
import { settle } from "./settle.ts";

let dir: string;
const repo = (): string => join(dir, "repo");
const hosts = (): string => join(dir, "hosts");
const host = (name = "h1", fields: Partial<Host> = {}): Host => ({
  name,
  address: join(hosts(), name),
  slots: 1,
  speed: 1,
  ...fields,
});

/** A slot or lock a dead job left, whose pid the kernel has since given to this process. */
async function reused(name: string): Promise<void> {
  const left = join(hosts(), "h1", "overflow", name);
  await mkdir(left, { recursive: true });
  await writeFile(join(left, "pid"), String(process.pid));
  await writeFile(join(left, "start"), "1");
}

/** A host's home with overflow switched on. */
async function enable(name = "h1"): Promise<void> {
  await mkdir(join(hosts(), name, "overflow"), { recursive: true });
  await writeFile(join(hosts(), name, "overflow", "ENABLED"), "");
}

function git(...args: string[]): void {
  execFileSync("git", ["-C", repo(), ...args], { stdio: "ignore" });
}

// A CI runner has under 15 GB of disk, and the other test files load its CPUs.
process.env.FLEETJOBS_HOST_MIN_DISK_GB = "0";
process.env.FLEETJOBS_HOST_MIN_MEM_GB = "0";
process.env.FLEETJOBS_HOST_MAX_OTHERS = "101";
process.env.FLEETJOBS_HOST_KEEP_FREE_GB = "0";
// Most of these tests start several rsync and node processes, which a loaded machine runs slowly.
vi.setConfig({ testTimeout: 20_000 });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fleetjobs-remote-"));
  await mkdir(join(repo(), "src"), { recursive: true });
  await writeFile(join(repo(), "src", "a.txt"), "source\n");
  await writeFile(join(repo(), ".gitignore"), "out/\n");
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "root", "--allow-empty");
  await enable();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // A host's eviction runs detached and may still be writing its lock and log.
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const job = (fields: Partial<Job> = {}): Job => ({
  ...testJob(repo()),
  argv: ["sh", "-c", "true"],
  max: 60,
  remote: "any",
  state: "running",
  owner: { pid: 1, start: 0 },
  ...fields,
});

const config = (fields: Partial<RemoteConfig> = {}): RemoteConfig => ({
  hosts: [host()],
  never: ["acme/*"],
  ...fields,
});

function mirrorOf(j: Job): Mirror {
  const m = eligibility(j, config());
  if ("local" in m) throw new Error(m.local);
  return m;
}

async function runOn(
  argv: string[],
  fields: Partial<Job> = {},
  transport: Transport = localTransport(hosts()),
  onRun?: NonNullable<Parameters<typeof runRemote>[0]["onRun"]>,
) {
  const j = job({ argv, ...fields });
  let stdout = "";
  let stderr = "";
  const result = await runRemote({
    store: join(dir, "store"),
    job: j,
    host: host(),
    mirror: mirrorOf(j),
    transport,
    out: {
      stdout: (chunk) => void (stdout += Buffer.from(chunk).toString()),
      stderr: (chunk) => void (stderr += Buffer.from(chunk).toString()),
    },
    say: (line) => void (stderr += `fleetjobs: ${line}\n`),
    ...(onRun === undefined ? {} : { onRun }),
  }).done;
  return { ...result, stdout, stderr };
}

describe("a run on a host", () => {
  beforeEach(() => mkdir(join(dir, "store", "hosts"), { recursive: true }));

  it.each([
    ["ssh is not installed", "none", ["true"]],
    ["the command is too long for one argument", "", ["vitest", "x".repeat(200_000)]],
  ])("reports a job that did not start when %s", async (_why, path, argv) => {
    const mirror = mirrorOf(job());
    if (path !== "") vi.stubEnv("PATH", join(dir, path));
    const sink = { stdout: () => {}, stderr: () => {} };
    const { signal } = new AbortController();
    const h = { ...host(), address: "h1.invalid" };
    expect(await sshTransport().run(h, mirror, argv, sink, signal)).toMatchObject({
      started: false,
    });
  });

  it("rejects the copy when rsync stops reading the list of ignored files", async () => {
    await writeFile(join(repo(), ".gitignore"), "*.skip\n");
    const ignored = Array.from({ length: 1000 }, (_, i) => `${i}-${"x".repeat(200)}.skip`);
    await Promise.all(ignored.map((name) => writeFile(join(repo(), name), "")));
    await mkdir(join(dir, "bin"));
    await writeFile(join(dir, "bin", "rsync"), "#!/bin/sh\nexec 0<&-\nsleep 0.2\nexit 12\n", {
      mode: 0o755,
    });
    vi.stubEnv("PATH", `${join(dir, "bin")}:${process.env.PATH}`);
    const sync = localTransport(hosts()).sync(host(), mirrorOf(job()));
    await expect(sync).rejects.toThrow("12");
  });

  it("keeps the job's exit when the time of the copy cannot be saved", async () => {
    await mkdir(join(dir, "store", "hosts", "h1.sync"));
    expect((await runOn(["sh", "-c", "exit 3"])).exit).toBe(3);
  });

  it("refuses to sync an ignored name that cannot be decoded", async () => {
    await writeFile(join(repo(), ".gitignore"), "*.ignored\n");
    await writeFile(
      Buffer.concat([Buffer.from(repo() + "/"), Buffer.from([255]), Buffer.from(".ignored")]),
      "",
    );
    await expect(localTransport(hosts()).sync(host(), mirrorOf(job()))).rejects.toThrow(/utf-8/i);
  });

  it("sends a same-size edit made half a second after the previous sync", async () => {
    const file = join(repo(), "src", "a.txt");
    const stamp = 1_700_000_000;
    await utimes(file, stamp, stamp);
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    await writeFile(file, "edited\n");
    await utimes(file, stamp + 0.5, stamp + 0.5);
    const result = await runOn(["cat", "src/a.txt"]);
    expect(result.stdout).toBe("edited\n");
  });

  it("brings back same-size output rewritten within the same second", async () => {
    const file = join(repo(), "out", "a.txt");
    const stamp = Math.floor(Date.now() / 1000) + 60;
    await mkdir(dirname(file));
    await writeFile(file, "old");
    await utimes(file, stamp, stamp);
    const result = await runOn([
      "node",
      "-e",
      `const fs = require("node:fs");
       fs.mkdirSync("out");
       fs.writeFileSync("out/a.txt", "new");
       fs.utimesSync("out/a.txt", ${stamp}, ${stamp + 0.5});`,
    ]);
    expect(result.exit).toBe(0);
    expect(await readFile(file, "utf8")).toBe("new");
  });

  it("brings back names containing line breaks or starting with rsync comment markers", async () => {
    const names = ["#report", ";summary", "two\nlines", "café\rdata"];
    const result = await runOn([
      "node",
      "-e",
      'for (const name of process.argv.slice(1)) require("node:fs").writeFileSync(name, name)',
      ...names,
    ]);
    expect(result.exit).toBe(0);
    for (const name of names) expect(await readFile(join(repo(), name), "utf8")).toBe(name);
  });

  it("runs the job on the mirror and brings back the files it wrote, checksums matching", async () => {
    const result = await runOn([
      "sh",
      "-c",
      "mkdir -p out && cat src/a.txt > out/b.txt; echo done",
    ]);
    expect(result.exit).toBe(0);
    expect(result.rerun).toBeUndefined();
    expect(result.stdout).toBe("done\n");
    expect(result.stderr).toContain("copied back 1 file(s)");
    expect(await readFile(join(repo(), "out", "b.txt"), "utf8")).toBe("source\n");
    expect(result.attempt).toMatchObject({ where: "h1", exit: 0 });
    const mirrored = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    expect(await readFile(join(mirrored, ".fleetjobs-changed"), "utf8")).toMatch(
      /^[0-9a-f]{64} {2}out\/b\.txt\0$/,
    );
  });

  it("keeps the synced working directory when the local directory becomes a symlink", async () => {
    const cwd = join(repo(), "src");
    const transport = localTransport(hosts());
    const result = await runOn(
      ["cat", "a.txt"],
      { cwd },
      {
        ...transport,
        async sync(h, m) {
          await transport.sync(h, m);
          await rm(cwd, { recursive: true });
          await symlink(dir, cwd);
        },
      },
    );
    expect(result.stdout, result.stderr).toBe("source\n");
  });

  it("runs from a symlinked checkout and a checkout path containing $ replacement patterns", async () => {
    // Control: running from a normal subdirectory of the checkout.
    const control = await runOn(["cat", "a.txt"], { cwd: join(repo(), "src") });
    expect(control.exit).toBe(0);
    expect(control.stdout).toBe("source\n");

    // Symlinked checkout whose link path is longer than the realpath git returns for --show-toplevel.
    const link = join(dir, "very-long-symlink-checkout");
    await symlink(repo(), link);
    const fromLinkRoot = await runOn(["cat", "src/a.txt"], { cwd: link });
    expect(fromLinkRoot.exit).toBe(0);
    expect(fromLinkRoot.rerun).toBeUndefined();
    expect(fromLinkRoot.stdout).toBe("source\n");
    const fromLinkSub = await runOn(["cat", "a.txt"], { cwd: join(link, "src") });
    expect(fromLinkSub.exit).toBe(0);
    expect(fromLinkSub.rerun).toBeUndefined();
    expect(fromLinkSub.stdout).toBe("source\n");

    // Checkout path containing `$&` (must not expand replacement patterns in host.ts).
    const dollarRepo = join(dir, "repo$&1");
    await mkdir(join(dollarRepo, "src"), { recursive: true });
    await writeFile(join(dollarRepo, "src", "a.txt"), "dollar\n");
    execFileSync("git", ["-C", dollarRepo, "init", "-q"], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        dollarRepo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qm",
        "root",
        "--allow-empty",
      ],
      { stdio: "ignore" },
    );
    const fromDollar = await runOn(["cat", "a.txt"], { cwd: join(dollarRepo, "src") });
    expect(fromDollar.exit).toBe(0);
    expect(fromDollar.rerun).toBeUndefined();
    expect(fromDollar.stdout).toBe("dollar\n");
  });

  it("verifies more output files than it can open at once", async () => {
    const result = await runOn(
      [
        "node",
        "-e",
        'for (let i = 0; i < 128; i++) require("node:fs").writeFileSync("out" + i, "")',
      ],
      {},
      {
        ...localTransport(hosts()),
        async fetch(h, m) {
          const output = execFileSync("sh", [
            "-c",
            'ulimit -n 64 && exec "$@"',
            "sh",
            process.execPath,
            "--input-type=module",
            "-e",
            `import { localTransport } from "${new URL("../src/transport.ts", import.meta.url).href}";
             const transport = localTransport(process.argv[1]);
             console.log(JSON.stringify(await transport.fetch({ name: process.argv[2] }, { root: process.argv[3] })));`,
            hosts(),
            h.name,
            m.root,
          ]);
          return JSON.parse(output.toString());
        },
      },
    );
    expect(result.exit).toBe(0);
    expect(result.stderr).toContain("copied back 128 file(s)");
  });

  it("rejects a file that changed after the host recorded its checksum", async () => {
    const transport = localTransport(hosts());
    const result = await runOn(
      ["sh", "-c", "head -c 524288 /dev/zero > output"],
      {},
      {
        ...transport,
        async fetch(h, m) {
          const path = join(hosts(), h.name, "overflow", `mirror${m.root}`, "output");
          await writeFile(path, "!", { flag: "a" });
          return transport.fetch(h, m);
        },
      },
    );
    expect(result.exit).toBe(74);
    expect(result.attempt.why).toBe("copy-back failed");
    expect(result.stderr).toContain("did not come back intact (output here is not the file");
  });

  it("copies back the rest when a file the job wrote is gone from the host", async () => {
    const transport = localTransport(hosts());
    const result = await runOn(
      ["sh", "-c", "mkdir -p out && echo built > out/a.txt && echo 1 > out/server.lock"],
      {},
      {
        ...transport,
        async fetch(h, m, retry) {
          // A test server the job left running removes its lock a moment after the job ends.
          await rm(join(hosts(), h.name, "overflow", `mirror${m.root}`, "out", "server.lock"), {
            force: true,
          });
          return transport.fetch(h, m, retry);
        },
      },
    );
    expect(result.exit).toBe(0);
    expect(result.stderr).not.toContain("trying once more");
    expect(result.stderr).toContain("copied back 1 file(s)");
    expect(await readFile(join(repo(), "out", "a.txt"), "utf8")).toBe("built\n");
  });

  it("retries by content when different output has the same size and timestamp", async () => {
    const path = join(repo(), "output");
    await writeFile(path, "stale");
    await utimes(path, 1700000000, 1700000000);
    const result = await runOn([
      "sh",
      "-c",
      "printf built > output && touch -d @1700000000 output",
    ]);
    expect(result.stderr).toContain("trying once more");
    expect(result.exit).toBe(0);
    expect(await readFile(path, "utf8")).toBe("built");
  });

  it("copies back again when the first copy lost the host", async () => {
    const transport = localTransport(hosts());
    let calls = 0;
    const result = await runOn(
      ["sh", "-c", "mkdir -p out && echo built > out/a.txt"],
      {},
      {
        ...transport,
        async fetch(h, m) {
          if (calls++ === 0) throw new Error("h1: host changed exited 255: Timeout");
          return transport.fetch(h, m);
        },
      },
    );
    expect(result.exit).toBe(0);
    expect(result.stderr).toContain("(h1: host changed exited 255: Timeout); trying once more");
    expect(await readFile(join(repo(), "out", "a.txt"), "utf8")).toBe("built\n");
  });

  it("leaves out a node_modules that links to another checkout, and removes one an earlier copy left", async () => {
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    await mkdir(mirror, { recursive: true });
    await symlink(join(dir, "elsewhere"), join(mirror, "node_modules"));
    await symlink(join(dir, "elsewhere"), join(repo(), "node_modules"));
    const result = await runOn(["sh", "-c", "test ! -L node_modules"]);
    expect(result.exit).toBe(0);
  });

  it("keeps the node_modules a host installed when the checkout links its own", async () => {
    const installed = join(hosts(), "h1", "overflow", `mirror${repo()}`, "node_modules", "dep");
    await mkdir(installed, { recursive: true });
    await symlink(join(dir, "elsewhere"), join(repo(), "node_modules"));
    expect((await runOn(["sh", "-c", "test -d node_modules/dep"])).exit).toBe(0);
  });

  it("brings back a node_modules folder the job writes into its output, not the installed one", async () => {
    await writeFile(join(repo(), "package.json"), "{}\n");
    const result = await runOn([
      "sh",
      "-c",
      "mkdir -p node_modules/.cache out/server/node_modules/dep && echo cache > node_modules/.cache/a && echo '{}' > out/server/package.json && echo traced > out/server/node_modules/dep/index.js && ln -s dep out/server/node_modules/link && touch -d 2020-01-01 out/server/package.json",
    ]);
    expect(result.exit).toBe(0);
    expect(result.stderr).toContain("copied back 3 file(s)");
    expect(await readlink(join(repo(), "out/server/node_modules/link"))).toBe("dep");
    expect(
      await readFile(join(repo(), "out", "server", "node_modules", "dep", "index.js"), "utf8"),
    ).toBe("traced\n");
    expect(existsSync(join(repo(), "node_modules"))).toBe(false);
  });

  it("leaves the installed node_modules on the host when the job rewrites its package.json", async () => {
    await writeFile(join(repo(), "package.json"), "{}\n");
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    const installed = join(hosts(), "h1", "overflow", `mirror${repo()}`, "node_modules", "dep");
    await mkdir(installed, { recursive: true });
    await writeFile(join(installed, "index.js"), "installed\n");
    const result = await runOn([
      "sh",
      "-c",
      'echo \'{"version":"2"}\' > package.json && echo cache > node_modules/dep/cache',
    ]);
    expect(result.exit).toBe(0);
    expect(await readdir(join(repo(), "node_modules", "dep"))).toEqual(["cache"]);
  });

  it("returns a repeated cache restore after a local clean without stale output", async () => {
    const build =
      "mkdir -p .output/server && echo built > .output/server/index.mjs && touch -d 2020-01-01 .output/server/index.mjs";
    expect((await runOn(["sh", "-c", build + " && touch .output/stale"])).exit).toBe(0);
    const output = join(repo(), ".output");
    await rm(output, { recursive: true });
    expect((await runOn(["sh", "-c", build])).exit).toBe(0);
    expect(await readFile(join(output, "server/index.mjs"), "utf8")).toBe("built\n");
    expect(existsSync(join(output, "stale"))).toBe(false);
  });

  it("brings back a file the job restored from a cache with its old time", async () => {
    const result = await runOn([
      "sh",
      "-c",
      "mkdir -p out && echo built > out/cached.js && touch -d 2020-01-01 out/cached.js",
    ]);
    expect(result.exit).toBe(0);
    expect(await readFile(join(repo(), "out", "cached.js"), "utf8")).toBe("built\n");
  });

  it("brings back the symlinks the job made in its output", async () => {
    const result = await runOn([
      "sh",
      "-c",
      "mkdir -p out/modules/.store/dep@1 && echo traced > out/modules/.store/dep@1/index.js && ln -s .store/dep@1 out/modules/dep",
    ]);
    expect(result.exit).toBe(0);
    expect(await readlink(join(repo(), "out", "modules", "dep"))).toBe(".store/dep@1");
    expect(await readFile(join(repo(), "out", "modules", "dep", "index.js"), "utf8")).toBe(
      "traced\n",
    );
  });

  it("runs the job when a file vanished while the checkout was copied", async () => {
    const bin = join(dir, "bin");
    const rsync = execFileSync("which", ["rsync"], { encoding: "utf8" }).trim();
    await mkdir(bin);
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`, "src");
    await mkdir(mirror, { recursive: true });
    await writeFile(join(mirror, "old.txt"), "stale");
    // A vanished file stays on the first file list, protecting its old copy from --delete.
    await writeFile(
      join(bin, "rsync"),
      `#!/bin/sh
set -e
if mkdir "${bin}/first" 2>/dev/null; then
  set -- --exclude=/src/old.txt "$@"
fi
"${rsync}" "$@"
exit 24
`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      expect(await runOn(["sh", "-c", "test ! -e src/old.txt && cat src/a.txt"])).toMatchObject({
        exit: 0,
        stdout: "source\n",
      });
    } finally {
      process.env.PATH = path;
    }
  });

  it("leaves the store pnpm makes at the mirror's root on the host", async () => {
    const result = await runOn([
      "sh",
      "-c",
      "mkdir -p .pnpm-store/v11/files out && echo package > .pnpm-store/v11/files/a && echo built > out/a.txt",
    ]);
    expect(result.stderr).toContain("copied back 1 file(s)");
    expect(existsSync(join(repo(), ".pnpm-store"))).toBe(false);
  });

  it("gives the job's temporary folder a node_modules of its own", async () => {
    const result = await runOn(["sh", "-c", 'test -d "$TMPDIR/node_modules" && echo own']);
    expect(result.stdout).toBe("own\n");
  });

  // Redirect only the host script's temp root so the sweep never touches real jobs.
  async function isolatedHost() {
    const script = join(dir, "host.mts");
    const source = await readFile(join(import.meta.dirname, "../src/host.ts"), "utf8");
    const root = join(dir, "tmps");
    const original = "`/tmp/fleetjobs-${process.getuid!()}`";
    expect(source).toContain(original);
    await writeFile(
      script,
      source.replace(original, () => JSON.stringify(root)),
    );
    const home = join(hosts(), "h1");
    await mkdir(join(home, "overflow", "mirror", repo()), { recursive: true });
    return async () => {
      const result = promisify(execFile)(
        process.execPath,
        [
          script,
          "run",
          "1",
          repo(),
          ".",
          "",
          "",
          "none",
          "test-run",
          "--",
          "sh",
          "-c",
          'echo made > "$TMPDIR/a.txt" && printf %s "$TMPDIR"',
        ],
        { env: { ...process.env, HOME: home } },
      );
      // EOF tells the host to cancel the job. Keep stdin open until it exits.
      result.child.stdin!.write("{}\n");
      return (await result).stdout;
    };
  }

  it("rejects a symlink temporary root before sweeping its target", async () => {
    const run = await isolatedHost();
    const target = join(dir, "target");
    await mkdir(target, { mode: 0o700 });
    const sentinel = join(target, "sentinel");
    await writeFile(sentinel, "keep");
    await utimes(sentinel, 1, 1);
    await symlink(target, join(dir, "tmps"));
    await expect(run()).rejects.toThrow(/unsafe temporary root/);
    expect(await readFile(sentinel, "utf8")).toBe("keep");
  });

  it("removes the job's temporary folder and aged leftovers but keeps live jobs", async () => {
    const run = await isolatedHost();
    const tmps = join(dir, "tmps");
    await mkdir(tmps, { mode: 0o700 });
    const left = join(tmps, "legacy");
    const live = join(tmps, `job-${process.pid}-abcdef`);
    const locked = join(tmps, "blocked");
    const taken = join(tmps, `job-${process.pid}-1-abcdef`);
    for (const path of [left, live, locked, taken]) {
      await mkdir(path);
      await writeFile(join(path, "a.txt"), "old\n");
      await utimes(path, 1, 1);
    }
    await chmod(locked, 0o500);
    let tmp: string;
    try {
      tmp = await run();
    } finally {
      if (existsSync(locked)) await chmod(locked, 0o700);
    }
    expect(existsSync(live)).toBe(true);
    expect(dirname(tmp)).toBe(tmps);
    expect(existsSync(tmp)).toBe(false);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(taken)).toBe(false);
  });

  it("takes a slot and an install lock whose dead holder's pid names another process now", async () => {
    await reused("fleetjobs-slot-1");
    await reused("pruning");
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "pnpm"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const result = await runOn(["true"], { max: 10 });
    expect(result.exit).toBe(0);
  });

  // Running jobs keep the version that started them, so two versions share a host after an update.
  it("shares slots with jobs of an earlier version, which know a holder by its pid alone", async () => {
    const slot = join(hosts(), "h1", "overflow", "fleetjobs-slot-1");
    await mkdir(slot, { recursive: true });
    await writeFile(join(slot, "pid"), String(process.pid));
    expect(await localTransport(hosts()).probe(host())).toMatchObject({ free: 0 });
    await rm(slot, { recursive: true });
    const { stdout } = await runOn([
      "sh",
      "-c",
      "kill -0 $(cat ~/overflow/fleetjobs-slot-1/pid) && echo alive",
    ]);
    expect(stdout).toBe("alive\n");
  });

  it("ends with the job when a process it left keeps the output open", async () => {
    const started = Date.now();
    const result = await runOn([
      "sh",
      "-c",
      "(for i in $(seq 60); do echo tick >&2; sleep 0.25; done) & echo hi; exit 3",
    ]);
    expect(result).toMatchObject({ exit: 3, stdout: "hi\n" });
    expect(Date.now() - started).toBeLessThan(12_000);
  });

  it("leaves git metadata and ignored output out of the mirror", async () => {
    await mkdir(join(repo(), "out"), { recursive: true });
    await writeFile(join(repo(), "out", "old.txt"), "ignored\n");
    const result = await runOn(["sh", "-c", "ls -a; test -e out || echo no out"]);
    expect(result.stdout).not.toContain(".git\n");
    expect(result.stdout).toContain("no out");
  });

  it("sends the ignored folders of generated types that a typecheck reads", async () => {
    await writeFile(join(repo(), ".gitignore"), "out/\ndist/\n.nuxt/\n.vitehub/\n");
    const folders = ["dist", ".nuxt", ".vitehub", join("apps", "web", ".vitehub")];
    for (const folder of folders) {
      await mkdir(join(repo(), folder), { recursive: true });
      await writeFile(join(repo(), folder, "types.d.ts"), "export {};\n");
    }
    await writeFile(join(repo(), "apps", "web", "index.ts"), "export {};\n");
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    expect(folders.filter((folder) => existsSync(join(mirror, folder, "types.d.ts")))).toEqual(
      folders,
    );
  });

  it("sends a .pem that git tracks and keeps an untracked one here", async () => {
    const fixtures = join(repo(), "packages", "blob", "test", "fixtures");
    await mkdir(fixtures, { recursive: true });
    await writeFile(join(fixtures, "key[1].pem"), "fixture\n");
    await writeFile(join(fixtures, "private.pem"), "key\n");
    git("add", join(fixtures, "key[1].pem"));
    for (const name of [".env.test.pem", ".dev.vars.pem"]) {
      await writeFile(join(fixtures, name), "secret");
      git("add", join(fixtures, name));
    }
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    const mirrored = join(hosts(), "h1", "overflow", `mirror${fixtures}`);
    expect(await readdir(mirrored)).toEqual(["key[1].pem"]);
  });

  it.each([
    ["a log fixture", "src/sample.log"],
    ["a source folder called coverage", "src/coverage/index.ts"],
    ["an env template", ".env.example"],
    ["a wrangler template with a suffix", ".dev.vars-local.example"],
    ["a wrangler template", "app/.dev.vars.example"],
    ["a fixture in a node_modules folder", "test/app/node_modules/dep/index.js"],
  ])("sends %s that git tracks", async (_what, path) => {
    await mkdir(dirname(join(repo(), path)), { recursive: true });
    await writeFile(join(repo(), path), "tracked\n");
    git("add", "-f", path);
    expect((await runOn(["cat", path])).stdout).toBe("tracked\n");
  });

  it.each(["src/coverage", "node_modules"])(
    "copies only tracked files inside %s",
    async (folder) => {
      const dir = join(folder, "nested");
      await mkdir(join(repo(), dir), { recursive: true });
      await writeFile(join(repo(), dir, "fixture.ts"), "tracked");
      await writeFile(join(repo(), dir, "generated.json"), "{}");
      git("add", "-f", join(dir, "fixture.ts"));
      await localTransport(hosts()).sync(host(), mirrorOf(job()));
      const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
      expect(await readdir(join(mirror, dir))).toEqual(["fixture.ts"]);
    },
  );

  it("leaves files inside submodules off the host", async () => {
    const commit = execFileSync("git", ["-C", repo(), "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    git("update-index", "--add", "--cacheinfo", `160000,${commit},src/vendor`);
    await mkdir(join(repo(), "src/vendor"));
    await writeFile(join(repo(), "src/vendor/file"), "nested");
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    expect(existsSync(join(mirror, "src/vendor/file"))).toBe(false);
  });

  it.each([true, false])("removes deleted fixtures (staged: %s)", async (staged) => {
    await mkdir(join(repo(), "node_modules"));
    await writeFile(join(repo(), "node_modules/fixture"), "tracked");
    git("add", "-f", "node_modules/fixture");
    const sync = () => localTransport(hosts()).sync(host(), mirrorOf(job()));
    await sync();
    const dir = join(hosts(), "h1", "overflow", `mirror${repo()}`, "node_modules");
    expect(await readdir(dir)).toEqual(["fixture"]);
    await writeFile(join(dir, "installed"), "");
    const hash = join(dirname(dir), ".fleetjobs-lockhash");
    await writeFile(hash, "cached");
    if (staged) git("rm", "-f", "node_modules/fixture");
    else await rm(join(repo(), "node_modules/fixture"));
    await sync();
    expect(await readdir(dir)).toEqual(["installed"]);
    expect(existsSync(hash)).toBe(false);
    await writeFile(join(dir, "fixture"), "reinstalled");
    await writeFile(hash, "cached");
    await sync();
    expect(await readFile(join(dir, "fixture"), "utf8")).toBe("reinstalled");
    expect(existsSync(hash)).toBe(true);
  });

  it("keeps a replaced directory as a link during the large file copy", async () => {
    const dir = join(repo(), "fixture");
    await mkdir(dir);
    await writeFile(join(dir, "big"), "");
    git("add", "fixture/big");
    await rm(dir, { recursive: true });
    await writeFile(join(hosts(), "big"), "");
    await truncate(join(hosts(), "big"), 51 * 1024 ** 2);
    await symlink(hosts(), dir);
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    expect(await readlink(join(hosts(), "h1", "overflow", `mirror${dir}`))).toBe(hosts());
  });

  it("restores tracked fixtures after a clean install", async () => {
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "pnpm"), "#!/bin/sh\nrm -rf node_modules && mkdir node_modules\n", {
      mode: 0o755,
    });
    await writeFile(join(repo(), "package.json"), "{}");
    await writeFile(join(repo(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await mkdir(join(repo(), "node_modules"));
    await writeFile(join(repo(), "node_modules/fixture"), "tracked");
    git("add", "-f", "node_modules/fixture");
    expect((await runOn(["cat", "node_modules/fixture"])).stdout).toBe("tracked");
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    await rm(join(mirror, "node_modules"), { recursive: true });
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    expect(existsSync(join(mirror, ".fleetjobs-lockhash"))).toBe(false);
  });

  it("sends a large file only when git tracks it and it is no secret", async () => {
    const secret = "a/b/c/d/e/.env.big";
    await mkdir(join(repo(), dirname(secret)), { recursive: true });
    for (const name of ["#tracked.bin", "other.bin", secret]) {
      await writeFile(join(repo(), name), "");
      await truncate(join(repo(), name), 51 * 1024 ** 2);
    }
    git("add", "#tracked.bin", secret);
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    const sent = ["#tracked.bin", "other.bin", secret].map((path) =>
      existsSync(join(mirror, path)),
    );
    expect(sent).toEqual([true, false, false]);
    git("rm", "--cached", "-f", "#tracked.bin");
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    expect(existsSync(join(mirror, "#tracked.bin"))).toBe(false);
  });

  it("keeps what a host installed beside a fixture in node_modules", async () => {
    await mkdir(join(repo(), "node_modules"));
    await writeFile(join(repo(), "node_modules", "fixture.js"), "");
    git("add", "-f", "node_modules/fixture.js");
    const installed = join(hosts(), "h1", "overflow", `mirror${repo()}`, "node_modules", "dep");
    await mkdir(installed, { recursive: true });
    await writeFile(join(installed, "index.js"), "");
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    expect(await readdir(join(installed, ".."))).toEqual(["dep", "fixture.js"]);
    expect(await readdir(installed)).toEqual(["index.js"]);
  });

  // Random trees of names the copy treats in a special way, copied, edited and copied again.
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("mirrors what git tracks, seed %i", async (seed) => {
    let state = seed;
    const roll = (n: number): number => {
      state = (state * 48271) % 2147483647;
      return state % n;
    };
    const pick = <T>(list: readonly T[]): T => list[roll(list.length)]!;
    const folders = ["src", "coverage", ".cache", "node_modules", "dist", "out", "a b", "[x]"];
    const names = ["a.ts", "a.log", "#b.log", " c.log", ".env.example", "k.pem", ".DS_Store", "*"];
    const sync = () =>
      localTransport(hosts()).sync(host(), {
        root: repo(),
        cwd: repo(),
        rootCommit: "",
        lockHash: "",
      });
    const list = (args: string[]): string[] =>
      execFileSync("git", ["-C", repo(), "ls-files", "-z", ...args], { encoding: "utf8" })
        .split("\0")
        .filter((path) => path !== "");
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 6; i++) {
        const path = join(...Array.from({ length: roll(4) }, () => pick(folders)), pick(names));
        await mkdir(dirname(join(repo(), path)), { recursive: true });
        await writeFile(join(repo(), path), `${round} ${i}`);
        if (roll(3) > 0) git("add", "-f", "--", `:(literal)${path}`);
      }
      const tracked = list([]);
      if (round > 0) await rm(join(repo(), pick(tracked)), { force: true });
      await sync();
      const here = tracked.filter((path) => existsSync(join(repo(), path)));
      const read = (root: string) =>
        Promise.all(
          here.map((path) => readFile(join(root, path), "utf8").catch(() => `${path} is missing`)),
        );
      expect(await read(mirror)).toEqual(await read(repo()));
      const keys = list(["-o"]).filter((path) => path.endsWith(".pem"));
      expect(keys.filter((path) => existsSync(join(mirror, path)))).toEqual([]);
      const gone = tracked.filter((path) => !here.includes(path));
      expect(gone.filter((path) => existsSync(join(mirror, path)))).toEqual([]);
    }
  });

  it("removes a deleted .pem from a reused mirror", async () => {
    await writeFile(join(repo(), "fixture.pem"), "fixture");
    git("add", "fixture.pem");
    const transport = localTransport(hosts());
    const mirrored = join(hosts(), "h1", "overflow", `mirror${repo()}`, "fixture.pem");
    await transport.sync(host(), mirrorOf(job()));
    expect(await readFile(mirrored, "utf8")).toBe("fixture");
    git("rm", "-f", "fixture.pem");
    await transport.sync(host(), mirrorOf(job()));
    expect(existsSync(mirrored)).toBe(false);
  });

  it("treats ignored names as literal paths, including line breaks and pattern characters", async () => {
    const ignored = ["private\na.txt", "private\\name", "private]", "private[?*\\]"];
    for (const name of ignored) await writeFile(join(repo(), name), "ignored");
    const transport = localTransport(hosts());
    await transport.sync(host(), mirrorOf(job()));
    const mirror = join(hosts(), "h1", "overflow", `mirror${repo()}`);
    for (const name of ignored) expect(existsSync(join(mirror, name))).toBe(true);
    const caches = ["node_modules", ".cache"];
    for (const folder of caches) {
      await mkdir(join(mirror, folder));
      await writeFile(join(mirror, folder, "keep"), "cached");
    }
    await writeFile(join(repo(), ".gitignore"), "private*\n");
    await transport.sync(host(), mirrorOf(job()));
    for (const name of ignored) expect(existsSync(join(mirror, name))).toBe(false);
    for (const folder of caches) expect(existsSync(join(mirror, folder, "keep"))).toBe(true);
    expect(existsSync(join(mirror, "src", "a.txt"))).toBe(true);
  });

  it("runs the job with the caller's variables over the host's own", async () => {
    const result = await runOn(["sh", "-c", 'echo "$VITEHUB_HOST $HOME"'], {
      env: { VITEHUB_HOST: "cloudflare" },
    });
    expect(result.stdout).toBe(`cloudflare ${join(hosts(), "h1")}\n`);
  });

  it("times the command alone, so copy in and copy back stay out of its share of the limit", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let active = false;
    const result = await runOn(
      ["sh", "-c", "true"],
      { max: 1 },
      {
        ...localTransport(hosts()),
        sync: async () => {
          expect(active).toBe(false);
          await vi.advanceTimersByTimeAsync(1100);
        },
        run: async (_host, _mirror, _argv, _out, signal) => {
          expect(signal.aborted).toBe(false);
          expect(active).toBe(true);
          await vi.advanceTimersByTimeAsync(100);
          return { started: true, exit: 0 };
        },
        fetch: async () => {
          expect(active).toBe(false);
          await vi.advanceTimersByTimeAsync(1100);
          return { ok: true, files: 0 };
        },
      },
      async (startedAt) => {
        if (startedAt === undefined) await vi.advanceTimersByTimeAsync(10);
        active = startedAt !== undefined;
      },
    );
    expect(result.exit).toBe(0);
    expect(result.attempt.seconds).toBe(2.31);
    expect(result.ran).toBe(0.1);
  });

  it("recovers only this run when ssh disconnects after the job finishes", async () => {
    const hook = join(dir, "disconnect.mjs");
    await writeFile(
      hook,
      `if (process.argv[2] === "run") {
        if (process.env.CUT_BEFORE) process.exit(255);
        const write = process.stderr.write.bind(process.stderr);
        process.stderr.write = (text) => String(text).startsWith("\\0") || write(text);
        process.on("beforeExit", () => { process.exitCode = 255 });
      }`,
    );
    vi.stubEnv("NODE_OPTIONS", `--import=${hook}`);
    try {
      const argv = ["sh", "-c", "echo once >> count; ln -s count .fleetjobs-result; echo done"];
      const result = await runOn(argv);
      expect(result.exit).toBe(0);
      expect(result.rerun).toBeUndefined();
      expect(result.stdout).toBe("done\n");
      expect(await readFile(join(repo(), "count"), "utf8")).toBe("once\n");
      const failed = await runOn(["sh", "-c", "exit 3"]);
      expect(failed.exit).toBe(3);
      expect(failed.rerun).toBeUndefined();
      vi.stubEnv("CUT_BEFORE", "1");
      expect(await runOn(argv)).toMatchObject({ exit: 255, rerun: "not started" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not recover partial output when the connection drops during the job", async () => {
    const hook = join(dir, "interrupt.mjs");
    await writeFile(
      hook,
      `if (process.argv[2] === "run") {
        process.stdout.once("pipe", source => {
          source.once("data", () => process.stdin.emit("end"));
        });
        process.on("beforeExit", () => { process.exitCode = 255 });
      }`,
    );
    vi.stubEnv("NODE_OPTIONS", `--import=${hook}`);
    try {
      const result = await runOn(["sh", "-c", "echo partial > count; echo ready; exec sleep 5"]);
      expect(existsSync(join(hosts(), "h1", "overflow", `mirror${repo()}`, "count"))).toBe(true);
      expect(result).toMatchObject({ exit: 255, rerun: "not started" });
      expect(existsSync(join(repo(), "count"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the command exit when the host cannot save the result", async () => {
    const result = await runOn(["sh", "-c", "mkdir .fleetjobs-result && exit 7"]);
    expect(result.exit).toBe(7);
    expect(result.rerun).toBeUndefined();
  });

  it.each([
    ["cannot write its marker", "true", ".fleetjobs-marker"],
    ["cannot save the list of changed files", "true", ".fleetjobs-changed"],
    ["is killed during the job", "echo half; kill -9 $PPID; sleep 1", ".fleetjobs-other"],
  ])("runs the job here when the host script %s", async (_, script, folder) => {
    await mkdir(join(hosts(), "h1", "overflow", `mirror${repo()}`, folder), { recursive: true });
    expect((await runOn(["sh", "-c", script])).rerun).toBe("not started");
  });

  it.each([
    ["Node", "ssh", "sh: 1: node: not found"],
    ["the job launcher", "nothing", ""],
  ])("runs the job here when the host lacks %s", async (_, program, message) => {
    const local = localTransport(hosts());
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, program), `#!/bin/sh\necho '${message}' >&2\nexit 127\n`, {
      mode: 0o755,
    });
    const run: Transport["run"] = (...args) => {
      vi.stubEnv("PATH", bin);
      return (program === "ssh" ? sshTransport() : local).run(...args);
    };
    try {
      expect((await runOn(["true"], {}, { ...local, run })).rerun).toBe("not started");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([200, 204, 255])("returns %i when the job itself exits so", async (exit) => {
    const result = await runOn(["sh", "-c", `exit ${exit}`]);
    expect(result.exit).toBe(exit);
    expect(result.rerun).toBeUndefined();
  });

  it("asks for a local run when the program is missing there", async () => {
    const result = await runOn(["no-such-program"]);
    expect(result.rerun).toBe("environment");
    expect(result.stderr).toContain("did not find a program on h1");
  });

  it("asks for a local run when a package is missing there and not here", async () => {
    const fail = async (name: string) => {
      const message = `Cannot find package '${name}' imported from ${repo()}/src/a.js`;
      await writeFile(join(repo(), "src", "fail.sh"), `echo "${message}" >&2; exit 1`);
      return runOn(["sh", "src/fail.sh"]);
    };
    await mkdir(join(repo(), "node_modules", "@acme", "built"), { recursive: true });
    await writeFile(join(repo(), ".gitignore"), "out/\nnode_modules\n");
    const result = await fail("@acme/built/sub");
    expect(result.rerun).toBe("environment");
    expect(result.stderr).toContain("did not find the package @acme/built on h1");
    expect((await fail("@acme/other")).rerun).toBeUndefined();
  });

  it("runs a job in a checkout with a file name that is not UTF-8", async () => {
    execFileSync("bash", ["-c", `echo x > $'${repo()}/src/\\xff.txt'`]);
    const result = await runOn(["true"]);
    expect(result).toMatchObject({ exit: 0 });
    expect(result.rerun).toBeUndefined();
  });

  it("reports a copy failure for a new output with a non-UTF-8 name", async () => {
    const result = await runOn(["bash", "-c", `echo x > $'\\xff.txt'`]);
    expect(result.exit).toBe(74);
    expect(result.stderr).toContain("not UTF-8");
  });

  it("reports changes inside a directory with a non-UTF-8 name", async () => {
    execFileSync("bash", ["-c", `cd "${repo()}" && mkdir $'\\xff' && echo a > $'\\xff/a'`]);
    const result = await runOn(["bash", "-c", `echo changed > $'\\xff/a'`]);
    expect(result.exit).toBe(74);
  });

  it("keeps a kill final when the host cannot save the output list", async () => {
    const result = await runOn(["sh", "-c", "mkdir .fleetjobs-changed; kill -KILL $$"]);
    expect(result.exit).toBe(137);
    expect(result.rerun).toBeUndefined();
  });

  // A job the host killed for memory must not run again on this computer, which others share.
  it.each([
    ["crashed", "SEGV", 139],
    ["was killed", "KILL", 137],
  ])("returns the exit of a job that %s", async (_what, signal, exit) => {
    const result = await runOn(["sh", "-c", `kill -${signal} $$`]);
    expect(result.exit).toBe(exit);
    expect(result.rerun).toBeUndefined();
  });

  it("reads the host's report wherever the connection splits it", () => {
    const id = "0f8b";
    const output = Buffer.from(`a\0b\0${id.slice(0, 2)}\0`);
    const text = Buffer.concat([output, Buffer.from(`\0${id} 3\n`)]);
    for (let first = 0; first <= text.length; first++)
      for (let second = first; second <= text.length; second++) {
        const seen: Uint8Array[] = [];
        const filter = resultFilter(id, (chunk) => void seen.push(chunk));
        for (const part of [
          text.subarray(0, first),
          text.subarray(first, second),
          text.subarray(second),
        ])
          filter.push(part);
        expect(filter.end()).toBe(3);
        expect(Buffer.concat(seen)).toEqual(output);
      }
    const cut = resultFilter(id, () => {});
    cut.push(text.subarray(0, -1));
    expect(cut.end()).toBeUndefined();
  });

  it.each([
    ["the last of two reports", "\0run 0\n", "\0run 3\n", 3],
    ["no report with output behind it", "\0run 0\ndone\n", "", undefined],
  ])("takes %s", (_what, output, report, exit) => {
    for (const parts of [[output + report], (output + report).split("")]) {
      let seen = "";
      const filter = resultFilter("run", (chunk) => void (seen += Buffer.from(chunk).toString()));
      for (const part of parts) filter.push(Buffer.from(part));
      expect(filter.end()).toBe(exit);
      expect(seen).toBe(output);
    }
  });

  it("returns a failing job's exit code", async () => {
    const result = await runOn(["sh", "-c", "echo broken >&2; exit 3"]);
    expect(result.exit).toBe(3);
    expect(result.rerun).toBeUndefined();
    expect(result.stderr).toContain("broken");
  });

  it("delivers the last bytes of a failing command to a slow reader", async () => {
    await localTransport(hosts()).sync(host(), mirrorOf(job()));
    const child = spawn(
      process.execPath,
      [
        join(import.meta.dirname, "../src/host.ts"),
        "run",
        "1",
        repo(),
        ".",
        "",
        "",
        "none",
        "test-run",
        "--",
        "sh",
        "-c",
        "head -c 2097152 /dev/zero; echo end; exit 9",
      ],
      { env: { ...process.env, HOME: join(hosts(), "h1") } },
    );
    child.stdin.write("{}\n");
    const closed = new Promise((resolve) => child.on("close", resolve));
    const output: Buffer[] = [];
    for await (const chunk of child.stdout) {
      output.push(chunk);
      await sleep(10);
    }
    expect(await closed).toBe(9);
    const bytes = Buffer.concat(output);
    expect(bytes.length).toBe(2097152 + 4);
    expect(bytes.subarray(-4).toString()).toBe("end\n");
  });

  it("only retries for a mirror error in the last million characters", async () => {
    const result = await runOn([
      "sh",
      "-c",
      "echo 'Error: spawn deno ENOENT'; head -c 1000000 /dev/zero; exit 9",
    ]);
    expect(result.exit).toBe(9);
    expect(result.rerun).toBeUndefined();
  });

  it("asks for a local run when a git command of the job failed, whatever the job printed", async () => {
    const result = await runOn([
      "sh",
      "-c",
      "git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo 'The root is not inside a Git worktree.'; exit 2; }",
    ]);
    expect(result.rerun).toBe("environment");
    expect(result.attempt).toMatchObject({ where: "h1", why: "environment" });
  });

  it("asks for a local run when a docker command of the job failed", async () => {
    // A host's docker daemon may mount another machine's folders, so the job's files are not there.
    const bin = join(hosts(), "h1", ".local/bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "docker"),
      "#!/bin/sh\necho 'a.sh: openBinaryFile: does not exist (No such file or directory)'\nexit 1\n",
      { mode: 0o755 },
    );
    const result = await runOn(["sh", "-c", 'docker run --rm -v "$PWD:/mnt" lint a.sh']);
    expect(result.rerun).toBe("environment");
    expect(result.attempt).toMatchObject({ where: "h1", why: "environment" });
  });

  it("keeps the exit code of a job that failed after its git commands worked", async () => {
    const result = await runOn(["sh", "-c", "git --version >/dev/null && exit 3"]);
    expect(result.exit).toBe(3);
    expect(result.rerun).toBeUndefined();
  });

  it.each([
    "fatal: not a git repository",
    "browserType.launch: Executable doesn't exist at /home/me/.cache/ms-playwright/webkit-2388/pw_run.sh",
    "Error: spawn deno ENOENT",
    "Error: spawnSync unzip ENOENT",
    "/usr/local/bin/git: line 3: grep: command not found",
    "sh: 1: fj_missing_tool: not found",
    "Error: connect ECONNREFUSED ::1:5432",
    // pnpm 11 installs before a script when a manifest asks for more than the host installed.
    "[ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY] Aborted removal of modules directory due to no TTY",
  ])("asks for a local run when the output shows a missing host resource: %s", async (line) => {
    const result = await runOn(["sh", "-c", 'echo "$1" >&2; exit 1', "sh", line]);
    expect(result.rerun).toBe("environment");
    expect(result.stderr).toContain("running it locally instead");
  });

  it("asks for a local run when a server of this machine refused the connection on the host", async () => {
    // A config file named the address: in the command it would have kept the job here.
    const result = await runOn([
      "sh",
      "-c",
      'echo "apiRequestContext.post: connect ECONNREFUSED 127.0.0.$1:41837" >&2; exit 1',
      "sh",
      "1",
    ]);
    expect(result.rerun).toBe("environment");
  });

  const scan = (path: string) => [
    "node",
    "-e",
    `require("node:fs").readdirSync(${JSON.stringify(path)})`,
  ];

  it("asks for a local run when the job missed a git-ignored file this checkout has", async () => {
    await mkdir(join(repo(), "out", "fixtures"), { recursive: true });
    const result = await runOn(scan("out/fixtures"));
    expect(result.rerun).toBe("environment");
    expect(result.attempt).toMatchObject({ where: "h1", exit: 1, why: "environment" });
    expect(result.stderr).toContain("did not find out/fixtures on h1");
  });

  it("asks for a local run when a shell did not find a git-ignored script", async () => {
    await mkdir(join(repo(), "out"));
    await writeFile(join(repo(), "out", "my check"), "exit 0\n");
    for (const shell of ["bash", "sh"]) {
      const result = await runOn(["sh", "-c", `exec ${shell} "$SCRIPT"`], {
        env: { SCRIPT: "out/my check" },
      });
      expect(result.rerun).toBe("environment");
      expect(result.stderr).toContain("did not find out/my check on h1");
    }
  });

  it("asks for a local run when the job missed a browser this checkout keeps in a git-ignored folder", async () => {
    const browser = join(repo(), "out", "my browsers", "chrome");
    await mkdir(dirname(browser), { recursive: true });
    await writeFile(browser, "");
    // As with PLAYWRIGHT_BROWSERS_PATH, the path reaches the job in a variable.
    const launch = (path: string) =>
      runOn(
        [
          "sh",
          "-c",
          'echo "browserType.launch: Executable doesn\'t exist at $BROWSER" >&2; exit 1',
        ],
        { env: { BROWSER: path } },
      );
    const missing = await launch(join(repo(), "out missing", "chrome"));
    expect(missing.rerun).toBeUndefined();
    const result = await launch(browser);
    expect(result.rerun).toBe("environment");
    expect(result.stderr).toContain(`did not find ${browser} on h1`);
  });

  it("asks for a local run when a shell could not write into a git-ignored folder this checkout has", async () => {
    await mkdir(join(repo(), "out", "logs"), { recursive: true });
    const result = await runOn(["bash", "-c", "echo done > out/logs/run.txt"]);
    expect(result.rerun).toBe("environment");
    expect(result.stderr).toContain("did not find out/logs on h1");
  });

  it("keeps the failure of a job that missed a file in a folder the host has", async () => {
    const result = await runOn(["bash", "-c", "exec < src/nowhere.ts"]);
    expect(result).toMatchObject({ exit: 1 });
    expect(result.rerun).toBeUndefined();
  });

  it("keeps the failure of a job that missed a file this checkout lacks too", async () => {
    const result = await runOn(scan("out/nowhere"));
    expect(result).toMatchObject({ exit: 1 });
    expect(result.rerun).toBeUndefined();
  });

  it("does not start on a host with overflow switched off", async () => {
    await rm(join(hosts(), "h1", "overflow", "ENABLED"));
    const result = await runOn(["sh", "-c", "true"]);
    expect(result).toMatchObject({ exit: 200, rerun: "not started" });
  });

  it("shows the first error of a failed install, not only the end of its log", async () => {
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    const trace = Array.from({ length: 40 }, (_, i) => `    at build (step ${i})`).join("\n");
    await writeFile(
      join(bin, "pnpm"),
      `#!/bin/sh\ncat <<'LOG'\ndist/errors.js 2 kB\nerror: Build failed with 1 error:\nTS9007: Function must have an explicit return type\n,-[src/a.ts:84:17]\n${trace}\nFailed\nLOG\nexit 1\n`,
      { mode: 0o755 },
    );
    await writeFile(join(repo(), "package.json"), "{}\n");
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const result = await runOn(["sh", "-c", "true"]);
    expect(result).toMatchObject({ exit: 203 });
    expect(result.stderr).toContain(" failed (full log there: ");
    expect(result.stderr).toContain(".fleetjobs-install.log):\nerror: Build failed with 1 error:");
    expect(result.stderr).toContain(",-[src/a.ts:84:17]");
    expect(result.stderr).toContain("(step 8)\n…\n");
    expect(result.stderr).toContain("(step 39)\nFailed");
    expect(result.stderr).not.toContain("(step 20)");
    expect(result.stderr).not.toContain("dist/errors.js");
  });

  it("shows the missing dependency before a long npm ci usage message", async () => {
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    const usage = "npm error Usage: npm ci\n".repeat(40);
    await writeFile(
      join(bin, "npm"),
      `#!/bin/sh\ncat >&2 <<'LOG'\nnpm error code EUSAGE\nnpm error Missing: example@1.0.0 from lock file\n${usage}npm error Run npm help ci\nLOG\nexit 1\n`,
      { mode: 0o755 },
    );
    await writeFile(join(repo(), "package.json"), "{}\n");
    await writeFile(join(repo(), "package-lock.json"), "{}\n");
    const result = await runOn(["sh", "-c", "true"]);
    expect(result.exit).toBe(203);
    expect(result.stderr).toContain("npm error code EUSAGE");
    expect(result.stderr).toContain("npm error Missing: example@1.0.0 from lock file");
    expect(result.stderr).toContain("npm error Run npm help ci");
  });

  it("runs the project's version of a tool the host has too", async () => {
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "vp"), "#!/bin/sh\necho host\n", { mode: 0o755 });
    await writeFile(
      join(bin, "pnpm"),
      "#!/bin/sh\nmkdir -p node_modules/.bin\nprintf '#!/bin/sh\\necho project\\n' > node_modules/.bin/vp\nchmod +x node_modules/.bin/vp\nln -s /bin/false node_modules/.bin/nice\n",
      { mode: 0o755 },
    );
    await writeFile(join(repo(), "package.json"), "{}\n");
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    for (const cwd of [repo(), join(repo(), "src")])
      expect(await runOn(["vp", "test"], { cwd })).toMatchObject({ exit: 0, stdout: "project\n" });
  });

  it("ignores a failed git probe during installation when the job fails", async () => {
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "pnpm"),
      "#!/bin/sh\ngit rev-parse HEAD || true\nmkdir -p node_modules\n",
      {
        mode: 0o755,
      },
    );
    await writeFile(join(repo(), "package.json"), "{}\n");
    await writeFile(join(repo(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const result = await runOn(["sh", "-c", "test -d node_modules && exit 3"]);
    expect(result.exit).toBe(3);
    expect(result.rerun).toBeUndefined();
  });

  it("installs dependencies once per lockfile", async () => {
    const bin = join(hosts(), "h1", ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "pnpm"),
      '#!/bin/sh\necho install >> "$HOME/installs"; mkdir -p node_modules\n',
    );
    await chmod(join(bin, "pnpm"), 0o755);
    await writeFile(join(repo(), "package.json"), "{}\n");
    await writeFile(join(repo(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const installs = async (): Promise<number> =>
      (await readFile(join(hosts(), "h1", "installs"), "utf8")).split("\n").length - 1;
    expect((await runOn(["sh", "-c", "test -d node_modules"])).exit).toBe(0);
    expect((await runOn(["sh", "-c", "test -d node_modules"])).exit).toBe(0);
    expect(await installs()).toBe(1);
    await writeFile(join(repo(), "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n");
    await runOn(["sh", "-c", "true"]);
    expect(await installs()).toBe(2);
  });

  async function wrappedInstall(pnpm: string, hook?: string): Promise<string> {
    const home = join(hosts(), "h1");
    const bin = join(home, ".local", "bin");
    const mirror = join(home, "overflow", "mirror", "work", "app");
    await mkdir(bin, { recursive: true });
    await mkdir(mirror, { recursive: true });
    await writeFile(join(bin, "pnpm"), pnpm, { mode: 0o755 });
    if (hook) {
      await writeFile(
        join(mirror, "package.json"),
        JSON.stringify({ scripts: { "pnpm:devPreinstall": hook } }),
      );
    }
    // Runs what follows "--" in the mirror, as the mount at the checkout's path would.
    await writeFile(
      join(bin, "bwrap"),
      `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; cd "${mirror}" && SANDBOX=checkout exec "$@"\n`,
      { mode: 0o755 },
    );
    const run = spawn(
      process.execPath,
      [
        join(import.meta.dirname, "../src/host.ts"),
        "run",
        "1",
        "/work/app",
        ".",
        "hash",
        "pnpm install",
        "bwrap",
        "test-run",
        "--",
        "true",
      ],
      { env: { ...process.env, HOME: home }, stdio: ["pipe", "ignore", "ignore"] },
    );
    // Left open: a host stops the job when its input closes.
    run.stdin.write("{}\n");
    expect(await new Promise((resolve) => run.on("close", resolve))).toBe(0);
    return home;
  }

  const recordInstall =
    '#!/bin/sh\necho "${SANDBOX:-mirror} $*" >> "$HOME/installs"; mkdir -p node_modules\n';

  it("lets pnpm handle devPreinstall in one wrapped install", async () => {
    const home = await wrappedInstall(recordInstall, "true");
    expect(await readFile(join(home, "installs"), "utf8")).toBe("checkout install\n");
  });

  // The CI run through pnpm test supplies the actual pnpm executable.
  const pnpm = process.env.npm_execpath;
  it.runIf(pnpm?.includes("pnpm"))(
    "runs devPreinstall once at the checkout before linking",
    async () => {
      const home = await wrappedInstall(
        `#!/bin/sh\nexec "${pnpm}" "$@"\n`,
        'test ! -d node_modules && echo "$SANDBOX" >> "$HOME/hooks"',
      );
      expect(await readFile(join(home, "hooks"), "utf8")).toBe("checkout\n");
    },
  );

  it.each([
    ['{"pendingBuilds":[]}', false],
    ['{"pendingBuilds":["pkg"]}', true],
    ["pendingBuilds: []", true],
  ] as const)("checks for pending scripts after linking with %s", async (metadata, rebuild) => {
    const home = await wrappedInstall(
      recordInstall +
        `if [ "$SANDBOX" = checkout ]; then echo '${metadata}' > node_modules/.modules.yaml; fi\n`,
    );
    const calls = await readFile(join(home, "installs"), "utf8");
    expect(calls.match(/install --ignore-scripts/g)).toHaveLength(2);
    expect(calls.includes("rebuild --pending")).toBe(rebuild);
  });

  it("skips a workspace rebuild with no pending scripts and a non-UTF-8 directory", async () => {
    const home = await wrappedInstall(
      recordInstall +
        `if [ "$SANDBOX" = checkout ]; then
  touch pnpm-workspace.yaml
  mkdir "$(printf '\\377')"
  echo '{"pendingBuilds":[]}' > node_modules/.modules.yaml
fi
`,
    );
    expect(await readFile(join(home, "installs"), "utf8")).not.toContain("rebuild --pending");
  });

  it("rebuilds pending workspace scripts with separate lockfiles", async () => {
    const home = await wrappedInstall(
      recordInstall +
        `if [ "$SANDBOX" = checkout ]; then
  echo 'sharedWorkspaceLockfile: false' > pnpm-workspace.yaml
  mkdir -p sub/node_modules
  echo '{"pendingBuilds":[]}' > node_modules/.modules.yaml
  echo '{"pendingBuilds":["."]}' > sub/node_modules/.modules.yaml
fi
`,
    );
    expect(await readFile(join(home, "installs"), "utf8")).toContain("rebuild --pending");
  });

  it("links packages from the shared store, then runs install scripts at the checkout's path", async () => {
    const home = await wrappedInstall(recordInstall);
    const store = join(home, "overflow", "store");
    expect((await readFile(join(home, "installs"), "utf8")).trim().split("\n")).toEqual([
      `mirror install --ignore-scripts --store-dir ${store}`,
      `checkout install --ignore-scripts --store-dir ${store}`,
      `checkout --store-dir ${store} -r rebuild --pending`,
    ]);
  });

  it.each(["finishes", "fails"])("honours cancellation before copy-in %s", async (outcome) => {
    const j = job();
    const run = vi.fn(async () => ({ started: true, exit: 0 }));
    const remote = runRemote({
      store: join(dir, "store"),
      job: j,
      host: host(),
      mirror: mirrorOf(j),
      transport: {
        ...localTransport(hosts()),
        sync: async () => {
          if (outcome === "fails") throw new Error("copy failed");
        },
        run,
      },
      out: { stdout: vi.fn(), stderr: vi.fn() },
      say: vi.fn(),
    });
    remote.stop();
    const result = await remote.done;
    expect(run).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exit: 130, attempt: { why: "cancelled" } });
    expect(result.rerun).toBeUndefined();
    expect(result.ran).toBeUndefined();
  });

  it("does not requeue a job when stopping it at the time limit closes ssh", async () => {
    const result = await runOn(
      ["sleep", "30"],
      { max: 1 },
      {
        ...localTransport(hosts()),
        sync: async () => {},
        run: async (_host, _mirror, _argv, _out, signal) => {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
          return { started: false, exit: 255 };
        },
      },
    );
    expect(result.exit).toBe(124);
    expect(result.rerun).toBeUndefined();
  });

  it("stops the job at its time limit", async () => {
    const result = await runOn(["sleep", "30"], { max: 1 });
    expect(result.exit).toBe(124);
    expect(result.stderr).toContain("FLEETJOBS_MAX");
  }, 15_000);
});

describe("which jobs may leave", () => {
  const why = (j: Job, c = config()): string | undefined => {
    const m = eligibility(j, c);
    return "local" in m ? m.local : undefined;
  };

  it("applies the same leave rules to light jobs", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const lint = job({ lane: "light", remote: "auto", argv: ["pnpm", "lint"] });
    expect(why(lint)).toBeUndefined();
    expect(why({ ...lint, remote: "never" })).toBe("FLEETJOBS_LOCAL=1 keeps it here");
    await writeFile(join(repo(), ".env"), "");
    expect(why(lint)).toContain("holds secrets");
  });

  it("keeps FLEETJOBS_LOCAL and repositories the config names here", async () => {
    expect(why(job({ remote: "never" }))).toBe("FLEETJOBS_LOCAL=1 keeps it here");
    git("remote", "add", "origin", "git@github.com:acme/portal.git");
    expect(why(job())).toBe("the config keeps acme/* here");
    expect(why(job(), config({ never: [] }))).toBeUndefined();
  });

  it("sends only builds, tests, typechecks and lint unless FLEETJOBS_REMOTE=1", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    expect(why(job({ remote: "auto", argv: ["pnpm", "build"] }))).toBeUndefined();
    expect(why(job({ remote: "auto", argv: ["sh", "-c", "pnpm vitest run"] }))).toBeUndefined();
    expect(why(job({ remote: "auto", argv: ["pnpm", "install"] }))).toBe(
      "only builds, tests, typechecks and lint run elsewhere",
    );
    expect(why(job({ remote: "auto", argv: ["pnpm", "test", "-t", "dev"] }))).toBeUndefined();
    expect(why(job({ remote: "auto", argv: ["pnpm", "test", "-t", "deploy"] }))).toBeUndefined();
    expect(why(job({ remote: "auto", argv: ["echo"] }))).toBe(
      "only builds, tests, typechecks and lint run elsewhere",
    );
    expect(why(job({ remote: "any", argv: ["echo"] }))).toBeUndefined();
  });

  it("reads what a package script runs when its name says nothing", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const scripts = {
      ready: "vp fmt && pnpm build && pnpm check && vitest",
      ship: "pnpm build && pnpm publish",
      tidy: "vp fmt",
      nested: "pnpm build && npm run upload",
      upload: "pnpm publish",
      server: "BASE_URL=http://localhost:3000 pnpm test",
      files: "vitest /tmp/data",
      cycle: "bun run cycle",
      verify: "yarn ready",
      suite: "npm test",
      test: "BASE_URL=http://localhost:3000 vitest",
      guarded: "vitest",
      preguarded: "docker compose up",
      selected: "vitest && npm --prefix packages/api run ready",
      mixed: "vitest /tmp/data && npm --prefix packages/api run ready",
      changed: "cd packages/api && npm run verify",
      wrapped: "vitest && sh -c 'npm run upload'",
      executed: "vitest && exec npm run upload",
      executedFiles: "exec npm run files",
      wrappedServer: "bash -lc 'npm run server'",
      moved: "vitest && env -C packages/api npm run verify",
    };
    await writeFile(join(repo(), "package.json"), JSON.stringify({ scripts }));
    const reason = (argv: string[]) => why(job({ remote: "auto", argv }));
    expect(reason(["pnpm", "ready"])).toBeUndefined();
    expect(reason(["sh", "-c", "pnpm run ready"])).toBeUndefined();
    expect(reason(["pnpm", "ship"])).toBe("only builds, tests, typechecks and lint run elsewhere");
    expect(reason(["pnpm", "tidy"])).toBeDefined();
    expect(reason(["echo", "ready"])).toBeDefined();
    expect(reason(["npm", "run", "suite"])).toContain("service on this machine");
    expect(reason(["npm", "run", "guarded"])).toBeDefined();
    expect(reason(["pnpm", "run", "guarded"])).toBeDefined();
    expect(reason(["pnpm", "changed"])).toBeDefined();
    expect(reason(["pnpm", "wrapped"])).toBeDefined();
    expect(reason(["sh", "-c", "pnpm run ready && npm publish; echo done"])).toBeDefined();
    expect(reason(["pnpm", "executed"])).toBeDefined();
    expect(why(job({ remote: "any", argv: ["pnpm", "executedFiles"] }))).toContain(
      "outside the checkout",
    );
    expect(reason(["pnpm", "moved"])).toBeDefined();
    expect(why(job({ remote: "any", argv: ["pnpm", "wrappedServer"] }))).toContain(
      "service on this machine",
    );
    expect(reason(["pnpm", "--filter", "api", "run", "test"])).toBeDefined();
    expect(reason(["pnpm", "run", "test", "--filter", "unit"])).toBeUndefined();
    expect(why(job({ remote: "any", argv: ["pnpm", "mixed"] }))).toContain("outside the checkout");
    expect(reason(["npm", "--prefix", "packages/api", "run", "ready"])).toBeDefined();
    expect(reason(["pnpm", "selected"])).toBeDefined();
    expect(why(job({ remote: "any", argv: ["pnpm", "files"] }))).toContain("outside the checkout");
    expect(why(job({ remote: "any", argv: ["pnpm", "server"] }))).toContain(
      "service on this machine",
    );
    expect(reason(["pnpm", "nested"])).toBeDefined();
    expect(reason(["npm", "run", "server"])).toContain("service on this machine");
    expect(reason(["bun", "run", "files"])).toContain("outside the checkout");
    expect(reason(["pnpm", "cycle"])).toBeDefined();
    expect(reason(["pnpm", "verify"])).toBeUndefined();
    expect(reason(["sh", "-c", "pnpm run tidy && echo ready"])).toBeDefined();
    expect(reason(["pnpm", "ready", "--", "ship"])).toBeUndefined();
  });

  it("keeps a browser runner started by its path here", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const reason = (argv: string[]) => why(job({ remote: "auto", argv }));
    expect(reason(["node", "node_modules/@playwright/test/cli.js", "test", "a.spec.ts"])).toBe(
      "only builds, tests, typechecks and lint run elsewhere",
    );
    expect(reason(["sh", "-c", "node_modules/cypress/bin/cypress run && pnpm test"])).toBeDefined();
    expect(reason(["pnpm", "test", "test/playwright/setup.test.ts"])).toBeUndefined();
  });

  it("reads -t after vp run as a flag without a value, and as a test name once a test runs", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const reason = (argv: string[]) => why(job({ remote: "auto", argv }));
    expect(reason(["pnpm", "exec", "vp", "run", "--cache", "-t", "@a/ui#build"])).toBeUndefined();
    expect(reason(["sh", "-c", "node_modules/.bin/vp run -t ui#build"])).toBeUndefined();
    expect(reason(["vp", "run", "-t", "deploy"])).toBeDefined();
    expect(reason(["vp", "run", "test", "-t", "deploy"])).toBeUndefined();
  });

  it("sends Vite Doctor and doctor scripts", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const reason = (argv: string[]) => why(job({ remote: "auto", argv }));
    expect(reason(["node_modules/.bin/vite-doctor", ".", "--strict"])).toBeUndefined();
    expect(reason(["pnpm", "exec", "vp", "run", "doctor:typescript"])).toBeUndefined();
  });

  it("keeps a job in a folder with its own lockfile here", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const cwd = join(repo(), "packages", "ui", "frameworks", "steps");
    await mkdir(cwd, { recursive: true });
    const test = (remote: Job["remote"]) => job({ remote, cwd, argv: ["pnpm", "test"] });
    expect(why(test("auto"))).toBeUndefined();
    await writeFile(join(repo(), "packages", "ui", "frameworks", "pnpm-lock.yaml"), "");
    expect(why(test("auto"))).toBe("packages/ui/frameworks installs from its own lockfile");
    expect(why(test("any"))).toBeUndefined();
  });

  it("ignores the whole test name or message when deciding where a job runs", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const reason = (argv: string[]) => why(job({ remote: "auto", argv }));
    expect(reason(["vitest", "-t", "does not deploy"])).toBeUndefined();
    expect(reason(["git", "commit", "-m", "repair the build"])).toBeDefined();
    expect(reason(["pnpm", "test", "--grep", "name", "--watch"])).toBeDefined();
    expect(reason(["sh", "-c", "vitest -t deploy"])).toBeUndefined();
    expect(reason(["sh", "-c", 'git commit -m "repair the build today"'])).toBeDefined();
    expect(reason(["sh", "-c", "vitest --grep='does not deploy today'"])).toBeUndefined();
    expect(reason(["sh", "-c", "vitest -t 'a test' --watch"])).toBeDefined();
  });

  it.each([".env.test.pem", ".dev.vars.pem"])("keeps tracked %s here", async (name) => {
    const path = join(repo(), name);
    await writeFile(path, "secret");
    git("add", name);
    expect(why(job())).toBe(`${path} holds secrets`);
  });

  it("preserves leading spaces in tracked .pem paths", async () => {
    await writeFile(join(repo(), " fixture.pem"), "");
    git("add", " fixture.pem");
    expect(why(job())).toBeUndefined();
  });

  it("keeps a job that names a service on this machine here", async () => {
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    const url = "postgres://postgres:bench@127.0.0.1:54433/postgres";
    const named = "it names a service on this machine (127.0.0.1:54433)";
    expect(why(job({ argv: ["env", `DB_URL=${url}`, "vp", "test", "run"] }))).toBe(named);
    expect(why(job({ env: { DB_URL: url } }))).toBe(named);
    expect(why(job({ remote: "any", env: { BASE: "http://localhost/api" } }))).toBe(
      "it names a service on this machine (localhost)",
    );
    expect(why(job({ env: { BASE: "http://localhost:8080?email=a@b.example" } }))).toBe(
      "it names a service on this machine (localhost:8080)",
    );
    expect(why(job({ argv: ["vp", "test", "--api", "[::1]:8080"] }))).toBe(
      "it names a service on this machine ([::1]:8080)",
    );
    // A proxy exception list and another machine's address name no service here.
    expect(
      why(job({ env: { NO_PROXY: "localhost,127.0.0.1", API: "https://db.example:5432" } })),
    ).toBeUndefined();
    // Here `localhost` is a user name and the number its password, which must not be printed.
    expect(
      why(job({ env: { DB_URL: "postgres://localhost:123456@db.example/app" } })),
    ).toBeUndefined();
  });

  it("accepts inline code longer than a filename", () => {
    expect(why(job({ argv: ["node", "-e", "x".repeat(300)] }))).toBeUndefined();
  });

  it("keeps npm test here when its script changes directory", async () => {
    const scripts = { test: "cd packages/app && vitest run src/a.test.ts out/b.test.ts" };
    await writeFile(join(repo(), "package.json"), JSON.stringify({ scripts }));
    expect(why(job({ remote: "auto", argv: ["npm", "test"] }))).toBe(
      "the command selects another package",
    );
  });

  it("keeps a command that names a git-ignored file here", async () => {
    await mkdir(join(repo(), "out"));
    await mkdir(join(repo(), "dist"));
    await writeFile(join(repo(), "out", "b.test.ts"), "");
    await writeFile(join(repo(), "out", "two words.test.ts"), "");
    await writeFile(join(repo(), "dist", "cli.js"), "");
    await writeFile(join(repo(), ".gitignore"), "out/\ndist/\n");
    expect(why(job({ argv: ["vitest", "run", "src/a.txt", "out/b.test.ts"] }))).toBe(
      "it names out/b.test.ts, which git ignores",
    );
    expect(why(job({ argv: ["vitest", "run", "src/a.txt", "out/two words.test.ts"] }))).toBe(
      "it names out/two words.test.ts, which git ignores",
    );
    expect(why(job({ argv: ["vitest", "run", "src/a.txt", "out"] }))).toBeUndefined();
    const shell = ["sh", "-c", 'vitest run src/a.txt "out/two words.test.ts"'];
    expect(why(job({ argv: shell }))).toBe("it names out/two words.test.ts, which git ignores");
    const escaped = ["sh", "-c", "vitest run src/a.txt out/two\\ words.test.ts"];
    expect(why(job({ argv: escaped }))).toBe("it names out/two words.test.ts, which git ignores");
    await mkdir(join(repo(), "out", "dist"));
    await writeFile(join(repo(), "out", "dist", "nested.js"), "");
    expect(why(job({ argv: ["node", "out/dist/nested.js"] }))).toContain("out/dist/nested.js");
    for (const argv of [
      ["vitest", "--config=out/two words.test.ts"],
      ["sh", "-c", 'vitest --config="out/two words.test.ts"'],
    ])
      expect(why(job({ argv }))).toBe("it names out/two words.test.ts, which git ignores");
    const scripts = { test: "vitest run src/a.txt out/b.test.ts" };
    await writeFile(join(repo(), "package.json"), JSON.stringify({ scripts }));
    expect(why(job({ argv: ["npm", "test"] }))).toContain("out/b.test.ts");
    await writeFile(join(repo(), "pnpm-lock.yaml"), "");
    expect(why(job({ remote: "auto", argv: ["corepack", "pnpm", "test"] }))).toContain(
      "out/b.test.ts",
    );
    await symlink("out", join(repo(), "fixtures"));
    git("add", "fixtures");
    expect(why(job({ argv: ["vitest", "run", "fixtures/b.test.ts"] }))).toContain("out/b.test.ts");
    await symlink("../outside", join(repo(), "link"));
    await writeFile(join(dir, "outside"), "");
    expect(why(job({ argv: ["vitest", "run", "link"] }))).toContain("outside the checkout");
    // The copy takes dist along.
    expect(why(job({ argv: ["node", "dist/cli.js"] }))).toBeUndefined();
  });

  it("keeps secrets under non-UTF-8 directory names here", () => {
    execFileSync("bash", ["-c", `mkdir $'\\xff' && touch $'\\xff/.env'`], { cwd: repo() });
    expect(why(job())).toContain(".env holds secrets");
  });

  it("keeps checkouts with secrets and commands that name /tmp here", async () => {
    expect(why(job({ argv: ["cat", "/tmp/x/y"] }))).toBe("it names files outside the checkout");
    await writeFile(join(repo(), "src", ".env.example"), "");
    expect(why(job())).toBeUndefined();
    await writeFile(join(repo(), "src", "fixture.pem"), "");
    git("add", "src/fixture.pem");
    expect(why(job())).toBeUndefined();
    await writeFile(join(repo(), "src", "key.pem"), "");
    expect(why(job())).toBe(`${join(repo(), "src", "key.pem")} holds secrets`);
    await rm(join(repo(), "src", "key.pem"));
    await writeFile(join(repo(), "src", ".env"), "TOKEN=1\n");
    expect(why(job())).toBe(`${join(repo(), "src", ".env")} holds secrets`);
  });

  it("forwards what the caller set and keeps jobs with secret-looking variables here", () => {
    const set = callerEnv({
      HOME: "/home/me",
      PATH: "/usr/bin",
      SSH_AUTH_SOCK: "/run/agent",
      ANTHROPIC_AUTH_TOKEN: "session",
      CLAUDE_CODE_SESSION_ID: "session",
      FLEETJOBS_REMOTE: "1",
      FLEETJOBS_JOB_ID: "parent",
      VITEHUB_HOST: "cloudflare",
      NPM_TOKEN: "s3cret",
      api_key: "s3cret",
    });
    expect(set).toEqual({
      env: { VITEHUB_HOST: "cloudflare" },
      secretEnv: ["NPM_TOKEN", "api_key"],
    });
    expect(why(job(set))).toBe("it sets variables that look like secrets: NPM_TOKEN, api_key");
    expect(why(job({ env: set.env }))).toBeUndefined();
  });
});

describe("the hosts the scheduler sees", () => {
  const store = (): string => join(dir, "store");

  it("probes a host at most every 15 seconds and reports a busy one", async () => {
    let probes = 0;
    const counting: Transport = {
      ...localTransport(hosts()),
      probe: async () => {
        probes++;
        return { free: 0, busy: "CPU pressure 80%, other processes use 60% of the CPUs" };
      },
    };
    const c = config({ hosts: [host("h1", { slots: 2 })] });
    const first = await hostStates(store(), c, () => counting, 1000);
    expect(first).toEqual([
      {
        name: "h1",
        slots: 2,
        running: 2,
        busy: "CPU pressure 80%, other processes use 60% of the CPUs",
        syncSeconds: 10,
        speed: 1,
      },
    ]);
    await hostStates(store(), c, () => counting, 1014);
    expect(probes).toBe(1);
    await hostStates(store(), c, () => counting, 1016);
    expect(probes).toBe(2);
  });

  it("marks a host that does not answer as down for two minutes", async () => {
    const down: Transport = {
      ...localTransport(hosts()),
      probe: () => Promise.reject(new Error("no route")),
    };
    const [state] = await hostStates(store(), config(), () => down, 1000);
    expect(state?.busy).toBe("down: no route");
    const [later] = await hostStates(store(), config(), () => localTransport(hosts()), 1100);
    expect(later?.busy).toBe("down: no route");
  });

  it("uses a host's answer that cannot be saved", async () => {
    await mkdir(join(store(), "hosts", "h1.json"), { recursive: true });
    const [state] = await hostStates(store(), config(), () => localTransport(hosts()), 1000);
    expect(state).toMatchObject({ name: "h1", slots: 1, running: 0 });
  });

  it("probes a real host script for free slots", async () => {
    const [state] = await hostStates(store(), config(), () => localTransport(hosts()), 1000);
    expect(state).toMatchObject({ name: "h1", slots: 1, running: 0 });
  });

  it("recovers from corrupt cached probe and sync files instead of rejecting", async () => {
    await mkdir(join(store(), "hosts"), { recursive: true });
    await writeFile(join(store(), "hosts", "h1.json"), "{truncated");
    await writeFile(join(store(), "hosts", "h1.sync"), "not-a-number");
    const [state] = await hostStates(store(), config(), () => localTransport(hosts()), 1000);
    expect(state).toEqual({
      name: "h1",
      slots: 1,
      running: 0,
      syncSeconds: 10,
      speed: 1,
    });
  });
});

describe("the supervisor with hosts", () => {
  const home = (): string => join(dir, "home");

  beforeEach(async () => {
    process.env.FLEETJOBS_DIR = join(dir, "store");
    process.env.FLEETJOBS_NO_SCOPE = "1";
    // The supervisors read their config from $HOME.
    process.env.HOME_BEFORE_REMOTE_TEST = process.env.HOME;
    process.env.HOME = home();
    await mkdir(join(home(), ".config/fleetjobs"), { recursive: true });
  });

  afterEach(async () => {
    const live = (await status()).filter((j) => j.state !== "done");
    await Promise.all(live.map((j) => cancel(j.id)));
    process.env.HOME = process.env.HOME_BEFORE_REMOTE_TEST;
    delete process.env.HOME_BEFORE_REMOTE_TEST;
    delete process.env.FLEETJOBS_DIR;
    delete process.env.FLEETJOBS_NO_SCOPE;
  });

  /** With speed 1000 the host finishes any job first, so the policy sends there all it may. */
  const fastHost = (local: object = {}, speed = 1000): Promise<void> =>
    writeFile(
      join(home(), ".config/fleetjobs/config.json"),
      JSON.stringify({ local, hosts: [host("h1", { speed })], never: ["acme/*"] }),
    );

  it("runs a queued light job on a host when local light slots are closed", async () => {
    await fastHost({ light: 0, lightExtra: 0 }, 1);
    const id = await submit(["sh", "-c", "echo ok > out.txt"], {
      cwd: repo(),
      remote: "any",
      lane: "light",
    });
    expect(await wait(id)).toBe(0);
    expect(await readFile(join(repo(), "out.txt"), "utf8")).toBe("ok\n");
    expect(await readJob(id)).toMatchObject({ where: "h1", lane: "light" });
    await settle(join(dir, "store"));
  }, 20_000);

  it("places a job on the host when the config closes the local slots", async () => {
    // As fast as this machine, the host loses to a local slot until the config closes them.
    await fastHost({ heavy: 0, idle: 0 }, 1);
    const id = await submit(["sh", "-c", "echo ok > out.txt"], { cwd: repo(), remote: "any" });
    expect(await wait(id)).toBe(0);
    expect(await readFile(join(repo(), "out.txt"), "utf8")).toBe("ok\n");
    const record = await readJob(id);
    expect(record).toMatchObject({ where: "h1", exit: 0, attempts: [{ where: "h1", exit: 0 }] });
    const failing = await submit(["sh", "-c", "head -c 131073 /dev/zero; echo kept; exit 5"], {
      cwd: repo(),
      remote: "any",
    });
    expect(await wait(failing)).toBe(5);
    expect(await readJob(failing)).toMatchObject({ where: "h1" });
    expect(await readFile(join(dir, "store", "jobs", failing, "stdout"), "utf8")).toBe(
      "\0".repeat(131073) + "kept\n",
    );
  }, 20_000);

  it("keeps a command the host could not run here, although it fails here too", async () => {
    await fastHost();
    const argv = ["sh", "-c", "echo 'fatal: not a git repository' >&2; exit 1"];
    const first = await submit(argv, { cwd: repo(), remote: "any" });
    expect(await wait(first)).toBe(1);
    expect((await readJob(first))?.attempts).toMatchObject([
      { where: "h1", why: "environment" },
      { where: "local", exit: 1 },
    ]);
    await settle(join(dir, "store"));
    const again = await submit(argv, { cwd: repo(), remote: "any" });
    expect(await wait(again)).toBe(1);
    expect((await readJob(again))?.attempts).toMatchObject([{ where: "local", exit: 1 }]);
    await settle(join(dir, "store"));
  }, 20_000);

  it.each([
    ["run", "heavy"],
    ["submit", "heavy"],
    ["run", "light"],
    ["submit", "light"],
  ])(
    "accepts a host-only build in auto mode (%s, %s)",
    async (mode, lane) => {
      await fastHost({ heavy: 0, idle: 0, light: 0, lightExtra: 0 });
      await writeFile(join(repo(), "pnpm-lock.yaml"), "");
      const bin = join(hosts(), "h1", ".local/bin");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await writeFile(join(bin, "fj-test-host-only"), "#!/bin/sh\necho host-only\nexit 7\n", {
        mode: 0o755,
      });
      const cli = new URL("../src/cli.ts", import.meta.url);
      const env = {
        PATH: "/usr/bin:/bin",
        HOME: home(),
        FLEETJOBS_DIR: join(dir, "store"),
        FLEETJOBS_NO_SCOPE: "1",
        FLEETJOBS_HOST_MIN_DISK_GB: "0",
        FLEETJOBS_HOST_MIN_MEM_GB: "0",
        FLEETJOBS_HOST_MAX_OTHERS: "101",
      };
      const fj = (...args: string[]) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [cli.pathname, ...args], {
            cwd: repo(),
            env,
            timeout: 10_000,
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
          child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        });
      const result = await fj(
        ...(mode === "run" ? [] : ["submit"]),
        ...(lane === "light" ? ["--light"] : []),
        "fj-test-host-only",
        "build",
      );
      if (mode === "submit") {
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toMatch(/^[0-9a-f]{10}\n$/);
      }
      const output = mode === "run" ? result : await fj("wait", result.stdout.trim());
      expect(output.code, JSON.stringify(output)).toBe(7);
      expect(output.stdout).toBe("host-only\n");
      await settle(env.FLEETJOBS_DIR);
    },
    20_000,
  );

  it("keeps a job whose caller set a secret here and stores only its name", async () => {
    await fastHost();
    process.env.FLEETJOBS_TEST_TOKEN = "s3cret";
    process.env.FLEETJOBS_TEST_TARGET = "cloudflare";
    const id = await submit(["sh", "-c", "echo $FLEETJOBS_TEST_TARGET"], {
      cwd: repo(),
      remote: "any",
    }).finally(() => {
      delete process.env.FLEETJOBS_TEST_TOKEN;
      delete process.env.FLEETJOBS_TEST_TARGET;
    });
    expect(await wait(id)).toBe(0);
    await settle(join(dir, "store"));
    expect(await readJob(id)).toMatchObject({
      where: "local",
      remote: "never",
      env: { FLEETJOBS_TEST_TARGET: "cloudflare" },
      secretEnv: ["FLEETJOBS_TEST_TOKEN"],
    });
    const stored = await Promise.all(
      [join("jobs", id, "job.json"), join("log", "jobs.jsonl")].map((file) =>
        readFile(join(dir, "store", file), "utf8"),
      ),
    );
    for (const text of stored) expect(text).not.toContain("s3cret");
  }, 20_000);

  it("reruns a job here when the host lacked something the job needs", async () => {
    await fastHost();
    const id = await submit(
      ["sh", "-c", "echo report; git status --short >/dev/null || exit 9; echo here"],
      { cwd: repo(), remote: "any" },
    );
    expect(await wait(id), await readFile(join(dir, "store", "jobs", id, "stderr"), "utf8")).toBe(
      0,
    );
    // The host printed `report` too, but only the run whose exit code stands may reach stdout.
    expect(await readFile(join(dir, "store", "jobs", id, "stdout"), "utf8")).toBe("report\nhere\n");
    const record = await readJob(id);
    expect(record?.attempts.map((a) => [a.where, a.why])).toEqual([
      ["h1", "environment"],
      ["local", undefined],
    ]);
    expect(record?.where).toBe("local");
  }, 20_000);

  it("keeps jobs here for a busy host and a repository the config names", async () => {
    await fastHost();
    await rm(join(hosts(), "h1", "overflow", "ENABLED"));
    const busy = await submit(["sh", "-c", "true"], { cwd: repo(), remote: "any" });
    expect(await wait(busy)).toBe(0);
    expect((await readJob(busy))?.where).toBe("local");
    const probe = JSON.parse(await readFile(join(dir, "store", "hosts", "h1.json"), "utf8"));
    expect(probe.busy).toContain("overflow is off");

    await enable();
    await rm(join(dir, "store", "hosts", "h1.json"));
    git("remote", "add", "origin", "https://github.com/acme/portal");
    const never = await submit(["sh", "-c", "true"], { cwd: repo(), remote: "any" });
    expect(await wait(never)).toBe(0);
    expect(await readJob(never)).toMatchObject({ where: "local", remote: "never" });
  }, 20_000);
});

describe("mirror eviction on a host", () => {
  const HOUR = 3_600_000;
  const overflow = (): string => join(hosts(), "h1", "overflow");
  const log = (): Promise<string> => readFile(join(overflow(), "evicted.log"), "utf8");

  /** A mirror of /work/<name> last used `ago` ms back, by its marker or, with none, its folder. */
  async function mirrorAt(name: string, ago: number, marker = true): Promise<string> {
    const path = join(overflow(), "mirror", "work", name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), "{}");
    const at = new Date(Date.now() - ago);
    if (marker) await writeFile(join(path, ".fleetjobs-mirror-used"), "");
    if (marker) await utimes(join(path, ".fleetjobs-mirror-used"), at, at);
    await utimes(path, at, at);
    return path;
  }

  const evict = (): void => {
    execFileSync(process.execPath, [join(import.meta.dirname, "../src/host.ts"), "evict"], {
      env: { ...process.env, HOME: join(hosts(), "h1") },
      stdio: "inherit",
    });
  };

  beforeEach(() => mkdir(join(dir, "store", "hosts"), { recursive: true }));
  afterEach(() => {
    process.env.FLEETJOBS_HOST_KEEP_FREE_GB = "0";
  });

  it("drops a mirror unused for three days whatever marker it has", async () => {
    const marked = await mirrorAt("marked", 4 * 24 * HOUR);
    const unmarked = await mirrorAt("unmarked", 4 * 24 * HOUR, false);
    const recent = await mirrorAt("recent", 24 * HOUR, false);
    evict();
    expect([existsSync(marked), existsSync(unmarked), existsSync(recent)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(await log()).toContain(`${unmarked}: unused for 3 days`);
  });

  it("drops a synced mirror no job ran in", async () => {
    await rm(join(overflow(), "ENABLED"));
    expect(await runOn(["sh", "-c", "true"])).toMatchObject({ exit: 200 });
    const mirror = join(overflow(), `mirror${repo()}`);
    const old = new Date(Date.now() - 4 * 24 * HOUR);
    await utimes(join(mirror, ".fleetjobs-mirror-used"), old, old);
    evict();
    expect(existsSync(mirror)).toBe(false);
    // Folders left empty above it go too.
    expect(existsSync(dirname(mirror))).toBe(false);
  });

  it("frees the least recently used mirrors under the keep-free line, then takes the job", async () => {
    const older = await mirrorAt("older", 5 * HOUR);
    const old = await mirrorAt("old", 2 * HOUR);
    const recent = await mirrorAt("recent", HOUR / 2);
    process.env.FLEETJOBS_HOST_KEEP_FREE_GB = "1000000";
    expect((await runOn(["sh", "-c", "echo ran"])).stdout).toBe("ran\n");
    for (let i = 0; i < 100 && existsSync(old); i++) await sleep(50);
    const lines = (await log()).trim().split("\n");
    expect(lines.map((line) => line.split(" ")[1])).toEqual([`${older}:`, `${old}:`]);
    expect(lines[0]).toContain("under 1000000 GB free");
    // Used in the last hour: a job may be about to start in it.
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(join(overflow(), `mirror${repo()}`))).toBe(true);
  });

  /** A package file in the shared store, linked into each of `mirrors`. */
  async function packageIn(name: string, ...mirrors: string[]): Promise<string> {
    const file = join(overflow(), "store", "v11", "files", "00", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, name);
    for (const mirror of mirrors) await link(file, join(mirror, name));
    return file;
  }

  it("deletes the store files only an evicted mirror linked", async () => {
    const idle = await mirrorAt("idle", 4 * 24 * HOUR);
    const recent = await mirrorAt("recent", HOUR / 2);
    const alone = await packageIn("alone", idle);
    const shared = await packageIn("shared", idle, recent);
    const index = join(overflow(), "store", "v11", "index.db");
    await writeFile(index, "");
    evict();
    expect([existsSync(alone), existsSync(shared), existsSync(index)]).toEqual([false, true, true]);
  });

  it("keeps the store and the other mirrors while a slot installs", async () => {
    const idle = await mirrorAt("idle", 5 * HOUR);
    const downloaded = await packageIn("downloaded");
    const slot = join(overflow(), "fleetjobs-slot-1");
    await mkdir(slot);
    await writeFile(join(slot, "pid"), String(process.pid));
    await writeFile(join(slot, "installing"), "");
    process.env.FLEETJOBS_HOST_KEEP_FREE_GB = "1000000";
    evict();
    expect([existsSync(downloaded), existsSync(idle)]).toEqual([true, true]);
    await rm(join(slot, "installing"));
    evict();
    expect([existsSync(downloaded), existsSync(idle)]).toEqual([false, false]);
  });

  it("yields while listing the store before any deletion", async () => {
    const idle = await mirrorAt("idle", 5 * HOUR);
    const index = join(overflow(), "store", "v11", "index");
    await mkdir(index, { recursive: true });
    await Promise.all(
      Array.from({ length: 1500 }, (_, i) => writeFile(join(index, String(i)), "")),
    );
    const slot = join(overflow(), "fleetjobs-slot-1");
    await mkdir(slot);
    await writeFile(join(slot, "pid"), String(process.pid));
    // Start the install on the first index read without racing the host process.
    const hook = join(overflow(), "install.mjs");
    await writeFile(
      hook,
      `
      import { Dir, writeFileSync } from "node:fs";
      const read = Dir.prototype.readSync;
      let count = 0;
      Dir.prototype.readSync = function () {
        if (this.path === ${JSON.stringify(index)} && ++count === 1)
          writeFileSync(${JSON.stringify(join(slot, "installing"))}, "");
        return read.call(this);
      };
      process.on("exit", () => console.log(count));
    `,
    );
    const reads = execFileSync(
      process.execPath,
      ["--import", hook, join(import.meta.dirname, "../src/host.ts"), "evict"],
      {
        env: { ...process.env, HOME: join(hosts(), "h1"), FLEETJOBS_HOST_KEEP_FREE_GB: "1000000" },
      },
    );
    expect(Number(reads)).toBeGreaterThan(0);
    expect(Number(reads)).toBeLessThan(1500);
    expect(existsSync(idle)).toBe(true);
    expect(existsSync(join(overflow(), "pruning"))).toBe(false);
  });

  it("stops deleting store files when a slot starts installing", async () => {
    await mirrorAt("idle", 4 * 24 * HOUR);
    const files = join(overflow(), "store", "v11", "files");
    const folders = Array.from({ length: 10 }, (_, i) => join(files, String(i).padStart(2, "0")));
    for (const folder of folders) {
      await mkdir(folder, { recursive: true });
      await Promise.all(
        Array.from({ length: 1000 }, (_, i) => writeFile(join(folder, String(i)), "")),
      );
    }
    const left = (): number => folders.reduce((n, folder) => n + readdirSync(folder).length, 0);
    const slot = join(overflow(), "fleetjobs-slot-1");
    await mkdir(slot);
    await writeFile(join(slot, "pid"), String(process.pid));
    const evicting = promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "../src/host.ts"), "evict"],
      { env: { ...process.env, HOME: join(hosts(), "h1") } },
    );
    // Without yielding to the event loop, so the install starts while most files are still there.
    const deadline = Date.now() + 15_000;
    while (left() === 10_000 && Date.now() < deadline);
    writeFileSync(join(slot, "installing"), "");
    await evicting;
    expect(left()).toBeGreaterThan(0);
    expect(left()).toBeLessThan(10_000);
    expect(existsSync(join(overflow(), "pruning"))).toBe(false);
  }, 30_000);

  it("evicts an idle mirror containing a non-UTF-8 directory", async () => {
    const idle = await mirrorAt("idle", 4 * 24 * HOUR);
    execFileSync("bash", ["-c", `mkdir $'\\xff'`], { cwd: idle });
    evict();
    expect(existsSync(idle)).toBe(false);
  });

  it("evicts past a lock whose dead holder's pid names another process now", async () => {
    // The job must not start an eviction of its own.
    await writeFile(join(overflow(), ".fleetjobs-evicted"), "");
    const idle = await mirrorAt("idle", 4 * 24 * HOUR);
    await reused("evicting");
    evict();
    expect(existsSync(idle)).toBe(false);
  });

  it("keeps the mirror a slot runs in", async () => {
    const running = await mirrorAt("running", 5 * 24 * HOUR);
    const idle = await mirrorAt("idle", 4 * 24 * HOUR);
    await mkdir(join(overflow(), "fleetjobs-slot-1"));
    await writeFile(join(overflow(), "fleetjobs-slot-1", "pid"), String(process.pid));
    await writeFile(join(overflow(), "fleetjobs-slot-1", "mirror"), running);
    evict();
    expect([existsSync(running), existsSync(idle)]).toEqual([true, false]);
  });

  it("keeps an old parent of a live nested mirror but not a similarly named neighbor", async () => {
    const parent = await mirrorAt("app", 5 * 24 * HOUR);
    const running = await mirrorAt("app/examples/demo", 4 * 24 * HOUR);
    const neighbor = await mirrorAt("app-old", 4 * 24 * HOUR);
    await mkdir(join(overflow(), "fleetjobs-slot-1"));
    await writeFile(join(overflow(), "fleetjobs-slot-1", "pid"), String(process.pid));
    await writeFile(join(overflow(), "fleetjobs-slot-1", "mirror"), running);
    evict();
    expect([existsSync(parent), existsSync(running), existsSync(neighbor)]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("counts nested last use toward age, recency, and eviction order", async () => {
    const parent = await mirrorAt("app", 5 * 24 * HOUR);
    const fresh = await mirrorAt("app/examples/fresh", HOUR / 2);
    const secondParent = await mirrorAt("other", 4 * 24 * HOUR);
    const newer = await mirrorAt("other/example", 2 * HOUR);
    const older = await mirrorAt("older", 5 * HOUR);

    evict();
    expect([existsSync(fresh), existsSync(newer), existsSync(older)]).toEqual([true, true, true]);

    process.env.FLEETJOBS_HOST_KEEP_FREE_GB = "1000000";
    evict();
    expect([existsSync(parent), existsSync(fresh), existsSync(secondParent)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(
      (await log())
        .trim()
        .split("\n")
        .map((line) => line.split(" ")[1]),
    ).toEqual([`${older}:`, `${secondParent}:`]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "logs a failed deletion and evicts the next mirror",
    async () => {
      const blocked = await mirrorAt("blocked", 5 * 24 * HOUR);
      const idle = await mirrorAt("idle", 4 * 24 * HOUR);
      const readOnly = join(blocked, "read-only");
      await mkdir(readOnly);
      await writeFile(join(readOnly, "file"), "not removable by the worker");
      await chmod(readOnly, 0o555);
      try {
        evict();
        expect(existsSync(idle)).toBe(false);
        const lines = await log();
        expect(lines).toContain(`${blocked}: could not evict`);
        expect(lines).toContain(`${idle}: unused for 3 days`);
      } finally {
        await chmod(readOnly, 0o755);
      }
    },
  );
});
