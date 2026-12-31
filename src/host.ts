// The host side of a remote job. The transport sends this file to the host with every call, so a
// host needs only Node, and it imports only Node's own modules. Modes:
//   probe <slots>                                         prints {"free":n,"busy":"..."}
//   run <slots> <root> <rel> <lockHash> <install> <wrap> <id> -- <argv...>
//                                                         reads the job's variables from stdin
//   result <root>                                         prints the last completed run's exit and id
//   changed <root>                                        prints the files the last run changed
//   evict                                                 deletes old mirrors, started by busy()
// The mirror of a checkout at <root> is ~/overflow/mirror<root>. Exit codes 200-205 mean the job
// did not start; 206 means it failed for something the mirror or this host lacks, not for the code.
// `run` ends its stderr with `\0<id> <exit>\n`. Without that line the caller has no result, so whatever
// breaks here before it, such as a full disk, never passes for the job's own failure.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, constants, homedir, hostname } from "node:os";
import { dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const base = join(homedir(), "overflow");
const GB = 1024 * 1024 * 1024;
/**
 * The busy rule's limits. A host may set them in its environment; the tests lower them, because a
 * CI runner has under 15 GB of disk and its other test files load the CPUs.
 */
const limit = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);
const MIN_MEM_GB = limit("FLEETJOBS_HOST_MIN_MEM_GB", 3);
const MIN_DISK_GB = limit("FLEETJOBS_HOST_MIN_DISK_GB", 15);
const MAX_OTHERS = limit("FLEETJOBS_HOST_MAX_OTHERS", 25);
/** Under this much free disk, mirrors go from the least recently used. */
const KEEP_FREE_GB = limit("FLEETJOBS_HOST_KEEP_FREE_GB", 30);
const HOUR = 3_600_000;
const mirrors = join(base, "mirror");
/** The pnpm store every mirror links its packages from. */
const store = join(base, "store");
/** Held while unused store files are deleted, so no install links one that is going away. */
const PRUNING = join(base, "pruning");
/** In a slot's folder while it installs. */
const INSTALLING = "installing";
/** Touched when a mirror is synced and when a job starts in it. */
const USED = ".fleetjobs-mirror-used";
/**
 * Matches what a mirror or its host lacks: .git, the caller's own /tmp files, Playwright's
 * browsers, a program the job starts that is not installed here, a server the caller started
 * on its own machine, which a config file may name where the command does not, and dependencies
 * a manifest asks for that the lockfile this host installed from does not have. pnpm 11 then
 * installs before the script and asks whether to replace node_modules, which no one answers here.
 */
const ENVIRONMENT_ERROR =
  /not a git repository|\/tmp\/claude-\d+\/|Executable doesn't exist at \S*ms-playwright|spawn(?:Sync)? \S+ ENOENT|: command not found|: \d+: \S+: not found$|connect ECONNREFUSED (?:127\.0\.0\.1|::1):\d+|ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY/m;
const TAIL_LENGTH = 1_000_000;
const KILL_AFTER_MS = 30_000;
const DAY_MS = 24 * 3600_000;

// `node host.ts <mode> ...` and `node -e <code> host <mode> ...` both leave the mode at argv[2].
const [mode, ...args] = process.argv.slice(2);
const name = hostname().split(".")[0];

function exit(code: number, message: string): never {
  process.stderr.write(`fleetjobs: ${message}\n`);
  process.exit(code);
}

// --- whether this host takes work ---

/** CPU jiffies: all, and the ones not spent idle or waiting on disk. */
function cpuTimes(): { all: number; busy: number } {
  const fields = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1);
  const values = fields.map(Number);
  const all = values.reduce((a, b) => a + b, 0);
  return { all, busy: all - values[3]! - values[4]! };
}

/** CPU jiffies used so far by each process our slots started, the slot holders included. */
function ourJiffies(): Map<number, number> {
  const parent = new Map<number, number>();
  const used = new Map<number, number>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue; // the process ended between the listing and the read
    }
    // The command name in field 2 may hold spaces, so fields are counted after its ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    parent.set(Number(entry), Number(fields[1]));
    used.set(Number(entry), Number(fields[11]) + Number(fields[12]));
  }
  const holders = new Set(slotPids());
  const ours = new Map<number, number>();
  for (const [pid, jiffies] of used)
    for (let p: number | undefined = pid; p !== undefined && p > 1; p = parent.get(p))
      if (holders.has(p)) {
        ours.set(pid, jiffies);
        break;
      }
  return ours;
}

/**
 * Why this host takes no job now, or undefined. Tasks waiting for a CPU 40% of the last 10 s
 * (pressure stall info) make it busy only while processes other than our jobs use a quarter of
 * its CPUs: our own jobs competing for the CPUs is what a slot count is for. Under 3 GB of free
 * memory or 15 GB of free disk it is busy too. Under 30 GB of free disk, and once an hour, it
 * starts evicting mirrors first.
 */
async function busy(): Promise<string | undefined> {
  // Before any refusal: a host too full to take jobs must still free its disk.
  const disk = freeDisk();
  if (disk < KEEP_FREE_GB * GB || due(join(base, ".fleetjobs-evicted"), HOUR)) startEvicting();
  if (!existsSync(join(base, "ENABLED"))) return `overflow is off (no ~/overflow/ENABLED)`;
  const meminfo = readFileSync("/proc/meminfo", "utf8");
  if (Number(/^MemAvailable:\s+(\d+)/m.exec(meminfo)?.[1]) * 1024 < MIN_MEM_GB * GB)
    return `under ${MIN_MEM_GB} GB free`;
  if (disk < MIN_DISK_GB * GB) return `under ${MIN_DISK_GB} GB disk`;
  // A kernel without pressure stall info leaves the call to what other processes use.
  const psi = existsSync("/proc/pressure/cpu")
    ? /^some avg10=([\d.]+)/m.exec(readFileSync("/proc/pressure/cpu", "utf8"))?.[1]
    : "100";
  const pressure = Math.floor(Number(psi));
  if (pressure < 40) return undefined;
  const [before, oursBefore] = [cpuTimes(), ourJiffies()];
  await sleep(1000);
  const [after, oursAfter] = [cpuTimes(), ourJiffies()];
  // Per process, so a job that ended in between subtracts nothing; its time counts as others'.
  let ours = 0;
  for (const [pid, jiffies] of oursAfter) ours += jiffies - (oursBefore.get(pid) ?? 0);
  const others = Math.max(0, after.busy - before.busy - ours);
  const share = Math.min(100, Math.round((100 * others) / Math.max(1, after.all - before.all)));
  return share >= MAX_OTHERS
    ? `CPU pressure ${pressure}%, other processes use ${share}% of the CPUs`
    : undefined;
}

function freeDisk(): number {
  const disk = statfsSync(homedir());
  return disk.bavail * disk.bsize;
}

/** Whether `stamp` is older than `ms`; touches it when it is, so one caller per period acts. */
function due(stamp: string, ms: number): boolean {
  const at = statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (Date.now() - at < ms) return false;
  mkdirSync(base, { recursive: true });
  touch(stamp);
  return true;
}

// --- mirrors: ~/overflow/mirror<checkout path> ---

/**
 * Each mirror with its last use, oldest last. A mirror is the first folder on a path under
 * ~/overflow/mirror that holds a file, so finding one reads only the folders above it. Its last
 * use is its marker's time, or the folder's own for a mirror that has none.
 */
function listMirrors(): { path: string; used: number }[] {
  const found: { path: string; used: number }[] = [];
  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (dir !== mirrors && entries.some((entry) => !entry.isDirectory())) {
      const used = statSync(join(dir, USED), { throwIfNoEntry: false }) ?? statSync(dir);
      found.push({ path: dir, used: used.mtimeMs });
    } else for (const entry of entries) if (entry.isDirectory()) visit(join(dir, entry.name));
  };
  if (existsSync(mirrors)) visit(mirrors);
  return found.sort((a, b) => b.used - a.used);
}

/** Only walk inside a candidate before deletion: it may contain another checkout's marker. */
function latestMirrorUse(path: string): number {
  let latest = 0;
  const dirs: Buffer[] = [Buffer.from(path)];
  for (let dir = dirs.pop(); dir !== undefined; dir = dirs.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true, encoding: "buffer" })) {
      const child = Buffer.concat([dir, Buffer.from(sep), entry.name]);
      if (entry.isDirectory()) dirs.push(child);
      else if (entry.name.toString() === USED && entry.isFile())
        latest = Math.max(latest, statSync(child, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    }
  }
  const own = statSync(join(path, USED), { throwIfNoEntry: false }) ?? statSync(path);
  return Math.max(latest, own.mtimeMs);
}

/** A recursive deletion must not include a live slot's checkout, even under a parent mirror. */
function hasLiveMirror(path: string): boolean {
  return slotMirrors().some((mirror) => mirror === path || mirror.startsWith(path + sep));
}

/**
 * Runs `evict` in a detached copy of this script, so the probe answers now and a deletion that
 * takes minutes finishes. `process.execArgv` and `argv[1]` start it the way this process started,
 * from a file or from `node -e`.
 */
function startEvicting(): void {
  spawn(process.execPath, [...process.execArgv, process.argv[1]!, "evict"], {
    detached: true,
    stdio: "ignore",
  }).unref();
}

/**
 * Deletes the store files no mirror links. False when a slot is installing: a file it just
 * downloaded has no link yet. An install waits for a prune to end, and a prune after a large
 * eviction takes minutes, so it also stops when a slot starts installing meanwhile.
 */
function pruneStore(): boolean {
  if (!existsSync(store)) return true;
  rmSync(PRUNING, { recursive: true, force: true });
  mkdirSync(PRUNING);
  try {
    hold(PRUNING);
    const installing = (): boolean =>
      liveSlots().some((slot) => existsSync(join(slot, INSTALLING)));
    const pending = [store];
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      if (installing()) return false;
      const dir = opendirSync(path);
      try {
        for (let seen = 0; ; seen++) {
          if (seen > 0 && seen % 128 === 0 && installing()) return false;
          const entry = dir.readSync();
          if (!entry) break;
          const file = join(path, entry.name);
          if (entry.isDirectory()) pending.push(file);
          // Only package files: pnpm's index has one link too, and pnpm downloads what it finds missing.
          if (entry.isFile() && file.includes(`${sep}files${sep}`) && statSync(file).nlink === 1)
            rmSync(file);
        }
      } finally {
        dir.closeSync();
      }
    }
    return true;
  } finally {
    rmSync(PRUNING, { recursive: true, force: true });
  }
}

/**
 * Deletes mirrors unused for three days, then the least recently used ones while free disk is
 * under FLEETJOBS_HOST_KEEP_FREE_GB. It keeps the mirrors a slot runs in and those used in the
 * last hour, which a job may be about to start in. Each deletion is a line in ~/overflow/evicted.log.
 * A mirror's packages take disk until the store is pruned. So when disk is short it prunes before it
 * deletes a mirror, and again after every ten.
 */
function evict(): void {
  const lock = join(base, "evicting");
  if (existsSync(lock) && !stale(lock)) return;
  rmSync(lock, { recursive: true, force: true });
  try {
    mkdirSync(lock);
  } catch {
    return; // another eviction took the lock first
  }
  const log = (path: string, message: string): void =>
    writeFileSync(join(base, "evicted.log"), `${new Date().toISOString()} ${path}: ${message}\n`, {
      flag: "a",
    });
  try {
    hold(lock);
    const candidates = listMirrors();
    let unpruned = freeDisk() < KEEP_FREE_GB * GB ? 10 : 0;
    for (let candidate = candidates.pop(); candidate !== undefined; candidate = candidates.pop()) {
      const { path, used } = candidate;
      const age = Date.now() - used;
      if (age < HOUR) break;
      if (unpruned === 10) {
        if (!pruneStore()) return;
        unpruned = 0;
      }
      const why =
        age > 3 * 24 * HOUR
          ? "unused for 3 days"
          : freeDisk() < KEEP_FREE_GB * GB
            ? `under ${KEEP_FREE_GB} GB free`
            : undefined;
      if (why === undefined) break;
      try {
        if (hasLiveMirror(path)) continue;
        const latest = latestMirrorUse(path);
        if (latest > used) {
          const index = candidates.findLastIndex((other) => other.used >= latest) + 1;
          candidates.splice(index, 0, { path, used: latest });
          continue;
        }
        if (hasLiveMirror(path)) continue;
        rmSync(path, { recursive: true, force: true });
      } catch (error) {
        log(path, `could not evict: ${String(error)}`);
        continue;
      }
      log(path, why);
      unpruned++;
      for (let dir = dirname(path); dir !== mirrors; dir = dirname(dir))
        try {
          rmdirSync(dir);
        } catch {
          break; // another mirror lives under it
        }
    }
    if (unpruned > 0) pruneStore();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// --- slots: ~/overflow/fleetjobs-slot-<i>/{pid,start} ---

const slotDir = (i: number): string => join(base, `fleetjobs-slot-${i}`);

/**
 * The start time of a running process, and undefined once it ended. It is field 22 of
 * /proc/<pid>/stat: without it, a process that gets a dead holder's pid passes for the holder.
 */
function startOf(pid: string | number): string | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    // Only a process that disappeared during open or read frees its slot.
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ESRCH")
    )
      return undefined;
    throw error;
  }
  // The command name in field 2 may hold spaces, so fields are counted after its ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[0] !== "Z" ? fields[19] : undefined;
}

/** Marks a slot or lock as this process's, the start time first, because the pid makes it held. */
function hold(dir: string): void {
  writeFileSync(join(dir, "start"), startOf(process.pid)!);
  writeFileSync(join(dir, "pid"), String(process.pid));
}

/** What the holder of a slot or lock wrote: empty before it did, and undefined without a slot. */
const holder = (dir: string): string | undefined => read(join(dir, "pid"));

/** Without a start time, as in the slots of a job that an earlier version started, the pid decides. */
const running = (pid: string, start: string | undefined): boolean => {
  const now = startOf(pid);
  return now !== undefined && (start === undefined || start === now);
};

/** A slot whose holder died, or that has had no pid for a minute, is free. */
function stale(dir: string): boolean {
  const held = holder(dir);
  if (held) return !running(held, read(join(dir, "start")));
  const stat = statSync(dir, { throwIfNoEntry: false });
  return stat === undefined || Date.now() - stat.mtimeMs > 60_000;
}

function liveSlots(): string[] {
  return readdirSync(base)
    .filter((entry) => /^fleetjobs-slot-\d+$/.test(entry))
    .map((entry) => join(base, entry))
    .filter((slot) => !stale(slot));
}

function slotPids(): number[] {
  if (!existsSync(base)) return [];
  return liveSlots().map((slot) => Number(holder(slot)));
}

/** The mirrors live slots run in. */
function slotMirrors(): string[] {
  return liveSlots()
    .map((slot) => read(join(slot, "mirror")))
    .filter((mirror): mirror is string => mirror !== undefined);
}

function freeSlots(slots: number): number {
  let free = 0;
  for (let i = 1; i <= slots; i++) if (!existsSync(slotDir(i)) || stale(slotDir(i))) free++;
  return free;
}

function claim(slots: number, mirror: string): string | undefined {
  for (let i = 1; i <= slots; i++) {
    const dir = slotDir(i);
    if (existsSync(dir) && stale(dir)) rmSync(dir, { recursive: true, force: true });
    try {
      mkdirSync(dir);
    } catch {
      continue; // another job holds it
    }
    hold(dir);
    writeFileSync(join(dir, "mirror"), mirror);
    return dir;
  }
  return undefined;
}

// --- running a job ---

interface RunArgs {
  slots: number;
  root: string;
  rel: string;
  lockHash: string;
  install: string[];
  wrap: boolean;
  argv: string[];
  /** The caller's variables for the job, which override the host's own. */
  env: Record<string, string>;
}

/**
 * Under bwrap the mirror is mounted at the checkout's own path, so absolute paths in configs,
 * output and the files a job writes are the ones on the local machine.
 */
function command(
  a: RunArgs,
  mirror: string,
  rel: string,
  argv: string[],
): [string, string[], string] {
  const nice = ["nice", "-n", "10", ...argv];
  return a.wrap
    ? [
        "bwrap",
        [
          "--dev-bind",
          "/",
          "/",
          "--bind",
          mirror,
          a.root,
          "--chdir",
          join(a.root, rel),
          "--die-with-parent",
          "--",
          ...nice,
        ],
        "/",
      ]
    : [nice[0]!, nice.slice(1), join(mirror, rel)];
}

// With separate workspace lockfiles each project records its own pending scripts.
function hasProjectModules(dir: Buffer): boolean {
  return readdirSync(dir, { withFileTypes: true, encoding: "buffer" }).some((entry) => {
    const name = entry.name.toString();
    if (!entry.isDirectory() || [".git", ".pnpm-store", "node_modules"].includes(name))
      return false;
    const project = Buffer.concat([dir, Buffer.from(sep), entry.name]);
    const metadata = Buffer.concat([project, Buffer.from("/node_modules/.modules.yaml")]);
    return existsSync(metadata) || hasProjectModules(project);
  });
}

/**
 * What installs a mirror's dependencies, in order. Linux refuses a hard link between two mounts,
 * so under bwrap pnpm cannot link from a store outside the mirror and would download a whole store
 * into each one. It links from the shared store at the mirror's own path first. Under bwrap it then
 * rewrites the paths it recorded and runs the install scripts, which record paths too.
 */
function* installs(a: RunArgs, mirror: string): Generator<ReturnType<typeof command>, void, void> {
  if (!a.wrap || a.install[0] !== "pnpm") return yield command(a, mirror, ".", a.install);
  // A pending rebuild skips devPreinstall. Let pnpm run the entire lifecycle at the
  // checkout path for these projects, including any configured script restrictions.
  const manifest = read(join(mirror, "package.json"));
  if (manifest) {
    try {
      const root: unknown = JSON.parse(manifest);
      if (root && typeof root === "object" && "scripts" in root) {
        const { scripts } = root;
        if (scripts && typeof scripts === "object" && "pnpm:devPreinstall" in scripts)
          return yield command(a, mirror, ".", a.install);
      }
    } catch {
      // Let pnpm diagnose malformed manifests.
      return yield command(a, mirror, ".", a.install);
    }
  }
  const link = [...a.install, "--ignore-scripts", "--store-dir", store];
  yield command({ ...a, wrap: false }, mirror, ".", link);
  yield command(a, mirror, ".", link);
  const modules = read(join(mirror, "node_modules", ".modules.yaml"));
  if (modules?.startsWith("{")) {
    try {
      const data: unknown = JSON.parse(modules);
      if (
        data &&
        typeof data === "object" &&
        "pendingBuilds" in data &&
        Array.isArray(data.pendingBuilds) &&
        data.pendingBuilds.length === 0 &&
        !(existsSync(join(mirror, "pnpm-workspace.yaml")) && hasProjectModules(Buffer.from(mirror)))
      )
        return;
    } catch {
      // Let pnpm interpret metadata we cannot read.
    }
  }
  yield command(a, mirror, ".", ["pnpm", "--store-dir", store, "-r", "rebuild", "--pending"]);
}

// A previous job or the installer may have replaced a parent with a link.
function fixturePath(mirror: string, path: string, create = false): string | undefined {
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return;
  let dir = mirror;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  }
  return join(mirror, path);
}

const FIXTURES = ".fleetjobs-fixtures";
function fixtures(mirror: string): string[] {
  const file = join(mirror, FIXTURES);
  return lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, "utf8").split("\0").filter(Boolean)
    : [];
}

function reconcile(mirror: string, list: string): void {
  mkdirSync(mirror, { recursive: true });
  // Copying a fixture can recreate node_modules before installed() sees the missing install.
  if (!lstatSync(join(mirror, "node_modules"), { throwIfNoEntry: false })?.isDirectory())
    rmSync(join(mirror, ".fleetjobs-lockhash"), { force: true });
  const current = new Set(list.split("\0"));
  for (const path of fixtures(mirror)) {
    if (current.has(path)) continue;
    // The fixture may have displaced a dependency file that only an install can restore.
    if (path.split("/").includes("node_modules"))
      rmSync(join(mirror, ".fleetjobs-lockhash"), { force: true });
    const file = fixturePath(mirror, path);
    if (file && !lstatSync(file, { throwIfNoEntry: false })?.isDirectory())
      rmSync(file, { force: true });
  }
  const pending = join(mirror, FIXTURES + "." + process.pid);
  writeFileSync(pending, list, { flag: "wx" });
  renameSync(pending, join(mirror, FIXTURES));
}

async function run(a: RunArgs): Promise<number | undefined> {
  const mirror = join(base, `mirror${a.root}`);
  if (!existsSync(mirror)) exit(202, `no mirror at ${mirror}`);
  touch(join(mirror, USED));
  const reason = await busy();
  if (reason !== undefined) exit(200, `${name} is busy: ${reason}`);
  const slot = claim(a.slots, mirror);
  if (slot === undefined) exit(200, `all ${a.slots} slots on ${name} are busy`);
  process.on("exit", () => rmSync(slot, { recursive: true, force: true }));

  const tmps = `/tmp/fleetjobs-${process.getuid!()}`;
  mkdirSync(tmps, { recursive: true, mode: 0o700 });
  // Recursive mkdir accepts a symlink to a directory. Never sweep through one.
  const root = lstatSync(tmps);
  if (!root.isDirectory() || root.uid !== process.getuid!() || (root.mode & 0o022) !== 0)
    exit(202, `unsafe temporary root: ${tmps}`);

  const cutoff = Date.now() - DAY_MS;
  for (const entry of readdirSync(tmps)) {
    const path = join(tmps, entry);
    try {
      const left = lstatSync(path);
      if (left.mtimeMs >= cutoff) continue;
      // Nested writes do not update the folder's mtime. Legacy entries have no owner.
      const held = /^job-(\d+)-(?:(\d+)-)?/.exec(entry);
      if (held && running(held[1]!, held[2])) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Another slot may have removed it, or a job may have left read-only files.
    }
  }
  const tmp = mkdtempSync(join(tmps, `job-${process.pid}-${startOf(process.pid)}-`));
  process.on("exit", () => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // Preserve the job's exit code. A later sweep can retry.
    }
  });
  // Vite keeps its temporary config in the nearest node_modules above a project. For a project a
  // test makes under TMPDIR that is /tmp/node_modules, which may be another user's on a host.
  mkdirSync(join(tmp, "node_modules"), { recursive: true });
  const workers = String(Math.max(1, Math.floor(availableParallelism() / 2)));
  const path = `${homedir()}/.local/bin:${homedir()}/.npm-global/bin:/usr/local/bin:${process.env.PATH}`;
  // The mirror has no .git, and each tool words that failure its own way; a docker daemon mounts
  // the folders of the machine it runs on, which on a host inside a container is not this one, so
  // a bind mount of the mirror is empty there. These two stand first on PATH and leave a mark when
  // the command fails, so such a job runs again at the caller's.
  const toolFailed = join(tmp, "tool-failed");
  const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;
  mkdirSync(join(tmp, "bin"));
  for (const tool of ["git", "docker"])
    writeFileSync(
      join(tmp, "bin", tool),
      `#!/bin/sh\nPATH=${quote(path)} ${tool} "$@"\nstatus=$?\n[ "$status" -eq 0 ] || : > ${quote(toolFailed)}\nexit "$status"\n`,
      { mode: 0o755 },
    );
  const env = {
    ...process.env,
    ...a.env,
    PATH: path,
    TMPDIR: tmp,
    VITEST_MAX_WORKERS: workers,
    // English messages, which the check for what a mirror lacks reads.
    LANGUAGE: "en",
  };

  if (a.install.length > 0 && !installed(mirror, a.lockHash)) {
    if (read(join(mirror, ".fleetjobs-install-failed")) === a.lockHash)
      exit(
        203,
        `dependencies for this lockfile failed to install on ${name} before (see ${mirror}/.fleetjobs-install.log)`,
      );
    process.stderr.write(`fleetjobs: installing dependencies on ${name}, once per lockfile\n`);
    // Before the wait: a prune that starts after this line sees it and stops.
    writeFileSync(join(slot, INSTALLING), "");
    while (existsSync(PRUNING) && !stale(PRUNING)) await sleep(200);
    // A clean install removes node_modules, including any tracked fixtures.
    const saved = new Map<string, string>();
    for (const path of fixtures(mirror)) {
      if (!path.split("/").includes("node_modules")) continue;
      const file = fixturePath(mirror, path);
      if (!file) continue;
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() && !stat?.isSymbolicLink()) continue;
      const backup = join(slot, `fixture-${saved.size}`);
      cpSync(file, backup, { verbatimSymlinks: true });
      saved.set(path, backup);
    }
    const log = openSync(join(mirror, ".fleetjobs-install.log"), "w");
    // CI=1: pnpm stops instead of asking when it would remove node_modules.
    const done = installs(a, mirror).every(
      ([cmd, cmdArgs, cwd]) =>
        spawnSync(cmd, cmdArgs, { cwd, env: { ...env, CI: "1" }, stdio: ["ignore", log, log] })
          .status === 0,
    );
    closeSync(log);
    rmSync(join(slot, INSTALLING));
    if (!done) {
      writeFileSync(join(mirror, ".fleetjobs-install-failed"), a.lockHash);
      const file = join(mirror, ".fleetjobs-install.log");
      exit(
        203,
        `installing dependencies on ${name} failed (full log there: ${file}):\n${failureLines(readFileSync(file, "utf8"))}`,
      );
    }
    for (const [path, backup] of saved) {
      const file = fixturePath(mirror, path, true);
      if (!file) exit(203, `cannot restore ${path} through a link`);
      rmSync(file, { force: true });
      cpSync(backup, file, { verbatimSymlinks: true });
    }
    writeFileSync(join(mirror, ".fleetjobs-lockhash"), a.lockHash);
    rmSync(join(mirror, ".fleetjobs-install-failed"), { force: true });
  }

  if (!existsSync(join(mirror, a.rel))) exit(202, `no ${a.rel} in the mirror`);
  const marker = join(mirror, ".fleetjobs-marker");
  touch(marker);
  const started = statSync(marker, { bigint: true }).ctimeNs;
  const before = outputs(mirror, started);
  // A host's own copy of a tool is another version than the project's, and can load its own
  // packages against the project's config. The caller's finds the project's, so the job's does too.
  const checkout = a.wrap ? a.root : mirror;
  const projectBins = [join(checkout, a.rel), checkout].map((dir) =>
    join(dir, "node_modules/.bin"),
  );
  // Keep bwrap and nice on the host PATH even if a dependency ships either launcher.
  const jobPath = [join(tmp, "bin"), ...projectBins, path].join(":");
  const [cmd, cmdArgs, spawnCwd] = command(a, mirror, a.rel, ["env", `PATH=${jobPath}`, ...a.argv]);
  const child = spawn(cmd, cmdArgs, {
    cwd: spawnCwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let tail = "";
  const keep = (chunk: Buffer): void => {
    // Trimming every chunk would copy the whole window for each write.
    tail += chunk.toString();
    if (tail.length >= 2 * TAIL_LENGTH) tail = tail.slice(-TAIL_LENGTH);
  };
  child.stdout.on("data", keep).pipe(process.stdout);
  child.stderr.on("data", keep).pipe(process.stderr);
  // The caller keeps stdin open while it waits; end of input means it went away or gave up.
  let interrupted = false;
  const stop = (): void => {
    interrupted = true;
    signalGroup(child.pid!, "SIGTERM");
    setTimeout(() => signalGroup(child.pid!, "SIGKILL"), KILL_AFTER_MS).unref();
  };
  process.stdin.on("end", stop).on("error", stop).resume();
  // Allow buffered output to drain, but descendants can keep writing indefinitely.
  // An interrupted group still needs its SIGKILL timer.
  child.on("exit", () => {
    setTimeout(() => {
      if (interrupted) return;
      child.stdout.destroy();
      child.stderr.destroy();
    }, 2_000).unref();
  });
  const code = await new Promise<number>((resolve) => {
    child.on("error", (error) => exit(204, `cannot start a job on ${name}: ${error.message}`));
    child.on("close", (status, signal) => resolve(status ?? 128 + constants.signals[signal!]));
  });
  // The caller keeps stdin open until we exit. Let the output pipes drain before then.
  process.stdin.off("end", stop).destroy();
  if (interrupted) return undefined;

  const list = join(mirror, ".fleetjobs-changed");
  try {
    if (code === 137) rmSync(list, { force: true });
    writeFileSync(list, changedSince(mirror, before, started));
  } catch (error) {
    if (code !== 137) throw error;
    process.stderr.write(
      `fleetjobs: could not list outputs after the job was killed: ${String(error)}\n`,
    );
    return code;
  }
  if (
    code !== 0 &&
    code !== 137 &&
    (existsSync(toolFailed) || ENVIRONMENT_ERROR.test(tail.slice(-TAIL_LENGTH)))
  ) {
    process.stderr.write(
      `fleetjobs: the job needs git metadata, docker, local /tmp files, a browser, dependencies newer than its lockfile or a program that ${name} lacks; running it locally instead\n`,
    );
    return 206;
  }
  return code;
}

/** The first line on stdin, which the caller writes before it waits. */
function firstLine(): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const take = (chunk: Buffer): void => {
      text += chunk.toString();
      const end = text.indexOf("\n");
      if (end === -1) return;
      process.stdin.off("data", take).pause();
      resolve(text.slice(0, end));
    };
    process.stdin.on("data", take);
  });
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The whole group already ended.
  }
}

const TAIL_LINES = 15;
const ERROR_LINES = 12;
/** How pnpm, npm, a compiler or a bundler starts the line that names what failed. */
const ERROR_LINE = /^npm error\b|\b(?:error|Error|ERROR)(?: TS\d+)?:|\bERR[!_]/;

/**
 * What to show of a failed install's log: its end, and the first error when that is further up.
 * A build in a postinstall script names the file and the error once, then prints a stack trace and
 * a summary longer than the end that is shown.
 */
function failureLines(log: string): string {
  const lines = log.trimEnd().split("\n");
  const tailAt = Math.max(0, lines.length - TAIL_LINES);
  const first = lines.findIndex((line) => ERROR_LINE.test(line));
  const cut = (from: number, to: number): string[] =>
    lines.slice(from, to).map((line) => (line.length > 300 ? `${line.slice(0, 300)}…` : line));
  if (first < 0 || first >= tailAt) return cut(tailAt, lines.length).join("\n");
  const end = Math.min(first + ERROR_LINES, tailAt);
  return [...cut(first, end), ...(end < tailAt ? ["…"] : []), ...cut(tailAt, lines.length)].join(
    "\n",
  );
}

function installed(mirror: string, lockHash: string): boolean {
  return (
    read(join(mirror, ".fleetjobs-lockhash")) === lockHash &&
    existsSync(join(mirror, "node_modules"))
  );
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return undefined; // not written yet
  }
}

function touch(file: string): void {
  closeSync(openSync(file, "a"));
  const now = new Date();
  utimesSync(file, now, now);
}

interface Outputs {
  /** Each file and symlink a job's output can hold, with its identity and metadata. */
  entries: Map<string, string>;
  /** The node_modules folders an install made, which are not output. */
  installed: Set<string>;
  undecodable: Map<string, string>;
}

// A warm mirror can already hold the same bytes and mtime after a local clean.
function fingerprint(stat: import("node:fs").BigIntStats): string {
  return `${stat.ino} ${stat.ctimeNs} ${stat.mtimeNs} ${stat.size}`;
}

/** What the mirror holds outside its installs. `since` is when the job started. */
function outputs(mirror: string, since: bigint, before?: Outputs): Outputs {
  const entries = new Map<string, string>();
  const installed = new Set<string>();
  const undecodable = new Map<string, string>();
  const remember = (raw: Buffer): void => {
    const stat = lstatSync(raw, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    undecodable.set(raw.toString("hex"), fingerprint(stat));
    if (stat.isDirectory())
      for (const child of readdirSync(raw, { encoding: "buffer" }))
        remember(Buffer.concat([raw, Buffer.from(sep), child]));
  };
  const walk = (dir: string, rel: string, written: boolean): void => {
    // A cache can restore the server manifest and its dependencies with old timestamps.
    const manifest = lstatSync(join(dir, "package.json"), { bigint: true, throwIfNoEntry: false });
    const installs =
      manifest !== undefined &&
      (!before ||
        before.entries.get(rel ? rel + "/package.json" : "package.json") === fingerprint(manifest));
    for (const entry of readdirSync(dir, { withFileTypes: true, encoding: "buffer" })) {
      const name = entry.name.toString();
      if (!entry.name.equals(Buffer.from(name))) {
        // Compare raw names so an unchanged input is harmless but a new output fails copy-back.
        remember(Buffer.concat([Buffer.from(dir + sep), entry.name]));
        continue;
      }
      if (name === ".git") continue;
      // pnpm keeps its store at the root of the mount when it cannot link from the usual one.
      if (rel === "" && name === ".pnpm-store") continue;
      const path = join(dir, name);
      const relPath = rel === "" ? name : `${rel}/${name}`;
      if (name === "node_modules" && installs) installed.add(relPath);
      // The job rewrote the package.json beside an install, so only what it wrote there is output.
      else if (entry.isDirectory())
        walk(path, relPath, written || before?.installed.has(relPath) === true);
      else if ((entry.isFile() || entry.isSymbolicLink()) && !name.startsWith(".fleetjobs-")) {
        // The job may have left a process that still removes files.
        const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (stat === undefined) continue;
        if (!written || stat.ctimeNs >= since) entries.set(relPath, fingerprint(stat));
      }
    }
  };
  walk(mirror, "", false);
  return { entries, installed, undecodable };
}

/**
 * `<sha256>  <path>` for every file and symlink the job left different from `before`, as
 * sha256sum -z prints. A build that restores its output from a cache keeps the files' old times,
 * so a file counts by what it was before the job, not by its time. A symlink's sum is its target's.
 */
function changedSince(mirror: string, before: Outputs, since: bigint): string {
  const lines: string[] = [];
  const after = outputs(mirror, since, before);
  for (const [path, state] of after.undecodable)
    if (before.undecodable.get(path) !== state) return INVALID_NAME;
  for (const [relPath, state] of after.entries) {
    if (before.entries.get(relPath) === state) continue;
    const path = join(mirror, relPath);
    const content = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
    lines.push(`${createHash("sha256").update(content).digest("hex")}  ${relPath}`);
  }
  return lines.map((line) => `${line}\0`).join("");
}

const INVALID_NAME = "an output filename is not UTF-8";

// Last, so every declaration above is initialized when a mode runs.
if (mode === "probe") {
  const reason = await busy();
  process.stdout.write(
    `${JSON.stringify(reason === undefined ? { free: freeSlots(Number(args[0])) } : { free: 0, busy: reason })}\n`,
  );
} else if (mode === "fixtures") {
  let list = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) list += chunk;
  if (Buffer.byteLength(list) !== Number(args[1])) exit(2, "incomplete fixture list");
  reconcile(join(base, `mirror${args[0]}`), list);
} else if (mode === "evict") {
  evict();
} else if (mode === "run") {
  const [slots, root, rel, lockHash, install, wrap, id, dashes, ...argv] = args;
  if (dashes !== "--" || argv.length === 0) exit(2, `bad run arguments: ${args.join(" ")}`);
  const line: unknown = JSON.parse(await firstLine());
  const env = Object.fromEntries(
    Object.entries(line ?? {}).filter(
      (pair): pair is [string, string] => typeof pair[1] === "string",
    ),
  );
  const code = await run({
    slots: Number(slots),
    root: root!,
    rel: rel!,
    lockHash: lockHash!,
    install: install === "" ? [] : install!.split(" "),
    wrap: wrap === "bwrap",
    argv,
    env,
  });
  if (code === undefined) exit(255, "connection lost during the job");
  process.exitCode = code;
  process.stderr.write(`\0${id} ${code}\n`);
  // Replace a link the job left in the mirror rather than writing through it.
  const result = join(base, `mirror${root}`, ".fleetjobs-result");
  const pending = `${result}.${process.pid}`;
  try {
    writeFileSync(pending, `${code} ${id}`, { flag: "wx" });
    renameSync(pending, result);
  } catch {
    // A full disk must not change the command's exit code on a working connection.
  }
} else if (mode === "result") {
  const result = join(base, `mirror${args[0]}`, ".fleetjobs-result");
  if (lstatSync(result, { throwIfNoEntry: false })?.isFile())
    process.stdout.write(read(result) ?? "");
} else if (mode === "changed") {
  const mirror = join(base, `mirror${args[0]}`);
  const file = join(mirror, ".fleetjobs-changed");
  // A process the job left running, such as a test server, removes its own files after the list was written.
  const changes = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (changes === INVALID_NAME) exit(1, changes);
  const left = changes
    .split("\0")
    .filter(
      (line) =>
        line !== "" &&
        lstatSync(join(mirror, line.slice(66)), { throwIfNoEntry: false }) !== undefined,
    );
  process.stdout.write(left.map((line) => `${line}\0`).join(""));
} else exit(2, `unknown mode ${mode}`);
