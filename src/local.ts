// The local machine's rules: the pressure and memory gates read from /proc, the slot counts from
// the config file, one systemd scope per job, the time limit, the retry after an out-of-memory
// kill, and the classes and fair-share usage the scheduler reads. Every path and command the
// rules touch is a field of `Machine`, so a test points them at a fake /proc and a fake systemd.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { constants } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { detectHost } from "whohosts";
import { allHosts } from "whohosts/adapters";
import type { Job, QueueState } from "./schema.ts";
import { commandArgs, words } from "./remote.ts";
import { addNight } from "./night.ts";
import { configFile, readConfig } from "./store.ts";
import { runtimeEnv, scopeActive, signalScope } from "./scope.ts";
import { readPressure } from "./pressure.ts";
import { HALF_LIFE, needGb } from "./policy.ts";

export interface Machine {
  /** Where /proc is. */
  proc: string;
  /** Where the cgroup tree is mounted. */
  cgroup: string;
  systemdRun: string;
  systemctl: string;
  /** Prints systemd-oomd's state, with the default limit of oomd.conf. */
  oomctl: string;
  /** Raises the job's chance of being the kernel's OOM victim; absent when the machine has none. */
  choom: string | undefined;
  configFile: string;
  /** The store: `oom/<scope>` markers and `night/<id>/` live under it. */
  storeDir: string;
  env: NodeJS.ProcessEnv;
  uid: number;
  /** How long a job that got TERM at its time limit may take to stop before KILL. */
  killAfterMs: number;
  /** How often the wait for memory looks again. */
  pollMs: number;
}

export function systemMachine(storeDir: string): Machine {
  return {
    proc: "/proc",
    cgroup: "/sys/fs/cgroup",
    systemdRun: "systemd-run",
    systemctl: "systemctl",
    oomctl: "oomctl",
    choom: onPath("choom", process.env.PATH ?? ""),
    configFile: configFile(),
    storeDir,
    env: process.env,
    uid: process.getuid!(),
    killAfterMs: 30_000,
    pollMs: 2_000,
  };
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false; // not here
  }
}

function onPath(name: string, path: string, cwd = process.cwd()): string | undefined {
  return path
    .split(delimiter)
    .map((dir) => resolve(cwd, dir, name))
    .find(isExecutable);
}

const GB = 1024 * 1024;
/** A cancelled job exits as a command stopped with Ctrl-C does. */
export const CANCELLED = 130;
const OOM_EXIT = 137;
const TIMEOUT_EXIT = 124;
const USAGE_WINDOW = 8 * HALF_LIFE;
const LONG_AFTER = 900;

// --- the config file ---

export interface LocalConfig {
  heavy: number;
  idle: number;
  light: number;
  lightExtra: number;
}

const DEFAULT_CONFIG: LocalConfig = { heavy: 2, idle: 1, light: 1, lightExtra: 1 };

/** The `local` block of the config file; the supervisor reads it again on every tick. */
export async function readLocalConfig(
  file: string,
  warn?: (message: string) => void,
): Promise<LocalConfig> {
  const parsed = await readConfig(file, warn);
  const local =
    typeof parsed === "object" && parsed !== null && "local" in parsed ? parsed.local : undefined;
  const config = { ...DEFAULT_CONFIG };
  for (const name of ["heavy", "idle", "light", "lightExtra"] as const) {
    const value =
      typeof local === "object" && local !== null ? Reflect.get(local, name) : undefined;
    if (typeof value === "number") config[name] = value;
  }
  return config;
}

// --- pressure and memory gates ---

function memAvailableKb(proc: string): number {
  return Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync(join(proc, "meminfo"), "utf8"))?.[1]);
}

/** A kernel without pressure stall info never opens an extra slot, so unavailable counts as 100 here. */
function pressure(proc: string, resource: "cpu" | "io" | "memory", kind: "some" | "full"): number {
  return readPressure(proc, resource, kind) ?? 100;
}

/**
 * What the scheduler reads of this machine. The third heavy slot opens while tasks wait for a CPU
 * under 10% of the time and for disk under 25%, and 8 GB are free; the second light slot while CPU
 * pressure is under 20% and 4 GB are free. Pressure stall info, not the load average, which
 * processes waiting on disk inflate.
 */
export function localState(proc: string): QueueState["local"] {
  const mem = memAvailableKb(proc);
  const cpu = pressure(proc, "cpu", "some");
  return {
    memAvailableKb: mem,
    idle: cpu < 10 && pressure(proc, "io", "full") < 25 && mem >= 8 * GB,
    lightRoom: cpu < 20 && mem >= 4 * GB,
  };
}

/**
 * What slowed the machine's tasks in the last five minutes, for the line a job stopped at its
 * time limit prints: on a busy machine a build that is only slow reaches the limit too. The
 * window can be longer than the job ran, so the line reports the pressure and does not say that
 * the job met it. Undefined on a quiet machine.
 */
function busyText(proc: string): string | undefined {
  const cpu = readPressure(proc, "cpu", "some", "avg300") ?? 0;
  const memory = readPressure(proc, "memory", "full", "avg300") ?? 0;
  const io = readPressure(proc, "io", "full", "avg300") ?? 0;
  const parts = [
    ...(cpu >= 50 ? [`tasks waited for a CPU ${cpu}% of the time`] : []),
    ...(memory >= 10 ? [`everything stalled for memory ${memory}%`] : []),
    ...(io >= 25 ? [`everything stalled for disk ${io}%`] : []),
  ];
  return parts.length === 0 ? undefined : `in the last 5 minutes ${parts.join(", ")}`;
}

const slotLane = (job: Job): Job["lane"] | undefined =>
  job.slot === undefined ? undefined : job.slot.startsWith("light") ? "light" : "heavy";

/**
 * Whether a job the scheduler placed in `slot` may start under the config's slot counts and the
 * memory a lane needs. Dev servers and watchers have no slot and are not counted.
 */
export function admit(
  lane: Job["lane"],
  slot: string | undefined,
  running: Job[],
  local: QueueState["local"],
  config: LocalConfig,
): boolean {
  if (local.memAvailableKb < needGb(lane) * GB) return false;
  const slotted = slot?.startsWith("light") ? "light" : "heavy";
  const limit =
    slotted === "light"
      ? config.light + (local.lightRoom ? config.lightExtra : 0)
      : config.heavy + (local.idle ? config.idle : 0);
  return running.filter((j) => j.where === "local" && slotLane(j) === slotted).length < limit;
}

// --- classes and fair-share usage from the log ---

/** The median of the last five runs among `logged` that `match`. */
function recent(logged: Job[], match: (job: Job) => boolean): number | undefined {
  const times: number[] = [];
  for (let i = logged.length - 1; i >= 0 && times.length < 5; i--) {
    const job = logged[i]!;
    if (job.exit === undefined || !job.attempts.length || !match(job)) continue;
    times.push(job.attempts.reduce((sum, a) => sum + a.seconds, 0));
  }
  times.sort((a, b) => a - b);
  return times.length === 0 ? undefined : times[Math.floor((times.length - 1) / 2)];
}

/**
 * How long a job with `ahead` jobs of its lane before it should wait, for the line a waiting job
 * prints: they share the places the lane holds now, each for the mean time the lane's
 * jobs that started in the last hour ran. The time those jobs waited says how the queue was when
 * they were submitted, which is a minute or two for a queue that a burst just filled. Undefined
 * when none ended.
 */
export function expectedWait(
  logged: Job[],
  lane: Job["lane"],
  now: number,
  ahead: number,
  running: Job[],
): number | undefined {
  // Dev servers and watchers bypass the queue. Remote runs have no local slot.
  const usesLane = (j: Job) => j.lane === lane && (j.where !== "local" || j.slot !== undefined);
  const runs = logged.flatMap((j) =>
    usesLane(j) && j.startedAt !== undefined && j.endedAt !== undefined && now - j.startedAt <= 3600
      ? [j.endedAt - j.startedAt]
      : [],
  );
  if (runs.length === 0) return undefined;
  const mean = runs.reduce((sum, seconds) => sum + seconds, 0) / runs.length;
  return (ahead * mean) / Math.max(running.filter(usesLane).length, 1);
}

/**
 * Short jobs: the last runs here took 30 seconds or less. Long jobs: they took 15 minutes or
 * more. A command without history of its own takes that of the same command in the repository's
 * other worktrees, since most tasks run in a new worktree; without that, a long job takes that of
 * the same first three words in this directory, and with neither, a time limit above the default
 * says the caller expects a long run.
 */
export function classify(job: Job, logged: Job[]): Pick<Job, "class" | "estimate"> {
  const below = relative(job.worktree, job.cwd);
  const argv = JSON.stringify(job.argv);
  const estimate =
    recent(logged, (j) => j.cwd === job.cwd && JSON.stringify(j.argv) === argv) ??
    (job.repo === undefined
      ? undefined
      : recent(
          logged,
          (j) =>
            j.repo === job.repo &&
            relative(j.worktree, j.cwd) === below &&
            JSON.stringify(j.argv) === argv,
        ));
  if (estimate !== undefined && estimate <= 30) return { class: "short", estimate };
  if (job.lane !== "heavy")
    return { class: "normal", ...(estimate === undefined ? {} : { estimate }) };
  if (estimate !== undefined)
    return { class: estimate >= LONG_AFTER ? "long" : "normal", estimate };
  const family = recent(
    logged,
    (j) =>
      j.cwd === job.cwd &&
      j.argv[0] === job.argv[0] &&
      j.argv[1] === job.argv[1] &&
      j.argv[2] === job.argv[2],
  );
  const long = family === undefined ? job.max === 0 || job.max > 1200 : family >= LONG_AFTER;
  return { class: long ? "long" : "normal" };
}

/** Keep future records: they can start counting before the supervisor refreshes the log. */
export function usageJobs(logged: Job[], now: number): Job[] {
  return logged.filter(
    (job) =>
      job.lane === "heavy" &&
      now - (job.endedAt ?? 0) <= USAGE_WINDOW &&
      job.attempts.some((attempt) => attempt.where === "local"),
  );
}

/** Each worktree's local heavy-slot seconds from finished jobs, halved every half hour. */
export function usageFrom(logged: Job[], now: number): Record<string, number> {
  const usage = new Map<string, number>();
  for (const job of logged) {
    const age = now - (job.endedAt ?? 0);
    if (job.lane !== "heavy" || age < 0 || age > USAGE_WINDOW) continue;
    for (const attempt of job.attempts)
      if (attempt.where === "local")
        usage.set(
          job.worktree,
          (usage.get(job.worktree) ?? 0) + attempt.seconds * Math.exp((-0.6931 * age) / HALF_LIFE),
        );
  }
  return Object.fromEntries(usage);
}

// --- dev servers and watchers ---

const SERVER_WORDS = /^(dev|serve|preview|watch|--watch|dev:.*|serve:.*|preview:.*)$/;
const SHELL = /^(?:ba|da|z|k)?sh$/;

function shellFile(args: readonly string[]): number {
  const shell = args.findIndex((arg) => SHELL.test(basename(arg)));
  if (shell < 0) return -1;
  for (let i = shell + 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--" || arg === "-") return i + 1;
    if (!/^[+-]/.test(arg)) return i;
    // With -c or -s the shell reads commands from a string or stdin.
    if (/^-[^-]*[cs]/.test(arg)) return -1;
    if (/^[+-][^-]*[oO]$/.test(arg) || arg === "--rcfile" || arg === "--init-file") i++;
  }
  return -1;
}

/** Dev servers and watchers hold memory, not CPU, and would keep a slot for their whole life. */
export function isServer(argv: readonly string[]): boolean {
  const args = commandArgs(argv);
  const file = shellFile(args);
  return args.some(
    (word, i) =>
      SERVER_WORDS.test(word.slice(word.lastIndexOf("/") + 1)) || (word === "start" && i !== file),
  );
}

// --- commands fleetjobs refuses ---

/** `pnpm store prune` walks the whole store and held a slot for hours; the disk timer runs it. */
export function refusal(argv: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  const list = words(argv);
  if (
    env.FLEETJOBS_MAINTENANCE === undefined &&
    list.some((w, i) => w === "store" && list[i + 1] === "prune")
  )
    return "pnpm store prune is not a queued job. slimbook-ttl2.timer prunes both stores daily at 04:30 (and slimbook-disk-guard2 at 92% disk); see the fleet skill's references/slimbook-disk.md.";
  return undefined;
}

const FORGEJO_WORDS = new Set(["version", "auth", "help", "repo", "pr", "issue", "login"]);

/**
 * A command that is neither a file nor on PATH would wait for a slot and then exit 127. Jobs are
 * spawned without a shell, so builtins don't count. The caller checks whether the job can run on a
 * host before reporting a local miss.
 */
export function notFound(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const name = argv[0];
  if (name === undefined) return undefined;
  if (
    name.includes("/")
      ? isExecutable(resolve(cwd, name))
      : onPath(name, env.PATH ?? "/usr/bin:/bin", cwd) !== undefined
  )
    return undefined;
  return `fj: ${name}: command not found${FORGEJO_WORDS.has(name) ? ". fj here is fleetjobs, not the Forgejo CLI." : ""}`;
}

// --- running one job here ---

export function duration(seconds: number): string {
  const s = Math.round(seconds);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** A time limit as people write it: `20m`, `1m30s`, `45s`, or `no limit` for 0. */
export function limitText(max: number): string {
  if (max === 0) return "no limit";
  return max >= 60 && max % 60 === 0 ? `${max / 60}m` : max < 60 ? `${max}s` : duration(max);
}

/** How far into its limit a job is: `3m10s of 20m (16%)`, or just the time when it has none. */
export function elapsedText(seconds: number, max: number): string {
  return max === 0
    ? duration(seconds)
    : `${duration(seconds)} of ${limitText(max)} (${Math.round((seconds / max) * 100)}%)`;
}

/** What the wrapper host (an app that starts the agents) limits; undefined outside one. */
const resourcesOf = (env: NodeJS.ProcessEnv) =>
  detectHost(env, { hosts: allHosts }).wrapper?.host.resources;

const sliceOf = (env: NodeJS.ProcessEnv): string =>
  env.FLEETJOBS_SLICE ?? resourcesOf(env)?.slice ?? "fleetjobs.slice";

/** The slice above fleetjobs', which the jobs share with the agents' sessions; its own without one. */
const parentSlice = (env: NodeJS.ProcessEnv): string => {
  const slice = sliceOf(env);
  return slice.includes("-") ? `${slice.replace(/-[^-]*$/, "")}.slice` : slice;
};

interface Scope {
  /** The command words that put the job in its scope, up to and including the `--`. */
  prefix: string[];
  unit: string;
}

/** The scope's command prefix, or undefined when the job runs plain (FLEETJOBS_NO_SCOPE, no user manager). */
function scopeFor(machine: Machine, unit: string): Scope | undefined {
  const { env } = machine;
  if (env.FLEETJOBS_NO_SCOPE) return undefined;
  const base = [machine.systemdRun, "--user", "--scope", "--quiet", `--slice=${sliceOf(env)}`];
  // systemd 259 expands scope arguments by default. Probe with $$ so older versions
  // that lack --expand-environment keep their scopes too.
  const probe = spawnSync(base[0]!, [...base.slice(1), "--collect", "echo", "$$"], {
    env: runtimeEnv(machine),
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
  });
  if (probe.status !== 0) return undefined; // no user manager: systemd-run fails before the job starts
  const post: string[] = [];
  if (probe.stdout.trim() === "$") post.push("--expand-environment=no");
  // Stopping the session still stops its job, as when they shared a cgroup. After= only for a
  // scope: a oneshot service stays "activating" until its script ends, so a job ordered after it
  // would never start.
  const cgroup = /^0::(.*)$/m.exec(readFileSync(join(machine.proc, "self/cgroup"), "utf8"))?.[1];
  const caller = cgroup?.slice(cgroup.lastIndexOf("/") + 1);
  if (
    caller !== undefined &&
    /\.(scope|service)$/.test(caller) &&
    cgroup!.includes(`/user@${machine.uid}.service/`)
  ) {
    post.push("-p", `BindsTo=${caller}`);
    if (caller.endsWith(".scope")) post.push("-p", `After=${caller}`);
  }
  post.push("--");
  // If the kernel OOM killer acts first, it picks the job: the wrapper host starts agents below it.
  const resources = resourcesOf(env);
  if (machine.choom !== undefined && resources !== undefined)
    post.push(machine.choom, "-n", String(resources.childOomScoreAdj), "--");
  return { prefix: [...base, `--unit=${unit}`, ...post], unit };
}

/** A unit's property, or "" when systemctl gives none or cannot start. */
const shown = (machine: Machine, property: string, unit: string): string =>
  // Node types stdout as a string, but it is null when the program does not start.
  (
    spawnSync(machine.systemctl, ["--user", "show", "-P", property, unit], {
      encoding: "utf8",
      env: runtimeEnv(machine),
    }).stdout ?? ""
  ).trim();

const oomMarker = (machine: Machine, unit: string): string => join(machine.storeDir, "oom", unit);

/**
 * Whether the job died for memory: systemd-oomd or the kernel (the scope's result is oom-kill), or
 * the wrapper host's guard, which leaves `oom/<scope>` in the store. Gives who killed it and the job's peak.
 */
async function oomKilled(
  machine: Machine,
  unit: string,
): Promise<{ by: string; peakKb: number } | undefined> {
  const result = shown(machine, "Result", unit);
  const peak = shown(machine, "MemoryPeak", unit);
  let peakKb = /^\d+$/.test(peak) ? Number(peak) / 1024 : 0;
  spawnSync(machine.systemctl, ["--user", "reset-failed", unit], { env: runtimeEnv(machine) });
  // No marker: the guard did not kill this job.
  const guard = resourcesOf(machine.env)?.guardMarker;
  const marker =
    guard === undefined
      ? undefined
      : await readFile(oomMarker(machine, unit), "utf8").catch(() => undefined);
  if (guard !== undefined && marker !== undefined) {
    const markedKb = Number(marker.split(/\s/)[0]);
    if (markedKb > peakKb) peakKb = markedKb;
    await rm(oomMarker(machine, unit)).catch(() => {
      // The marker already told us why this unit ended.
    });
    return { by: guard, peakKb };
  }
  return result === "oom-kill" ? { by: "systemd-oomd or the kernel", peakKb } : undefined;
}

/** A file of a cgroup, or undefined for a cgroup without it, which has no such limit. */
function cgroupFile(dir: string, name: string): string | undefined {
  try {
    return readFileSync(join(dir, name), "utf8").trim();
  } catch {
    return undefined;
  }
}

/** The kB a cgroup may still use before `limit`; infinite when it sets none. */
function roomKb(dir: string, limit: "memory.high" | "memory.max"): number {
  const max = cgroupFile(dir, limit);
  const current = cgroupFile(dir, "memory.current");
  if (!/^\d+$/.test(max ?? "") || !/^\d+$/.test(current ?? "")) return Number.POSITIVE_INFINITY;
  return (Number(max) - Number(current)) / 1024;
}

/** The kB of file cache in a cgroup that nothing used lately, which the kernel drops first. */
function idleCacheKb(dir: string): number {
  return (
    Number(/^inactive_file (\d+)$/m.exec(cgroupFile(dir, "memory.stat") ?? "")?.[1] ?? 0) / 1024
  );
}

/** Less available memory than this is a shortage. the wrapper host's guard draws the same line. */
const SHORT_KB = 4 * GB;

/** The kB left in the jobs' slice and the slices above it, counting idle file cache, which fills any limited cgroup. */
function chainRoomKb(machine: Machine, parent: string): number {
  const root = resolve(machine.cgroup);
  let room = Number.POSITIVE_INFINITY;
  for (
    let dir = join(parent, sliceOf(machine.env));
    dir !== root && dir !== dirname(dir);
    dir = dirname(dir)
  )
    room = Math.min(
      room,
      Math.min(roomKb(dir, "memory.high"), roomKb(dir, "memory.max")) + idleCacheKb(dir),
    );
  return room;
}

/**
 * Whether memory is short: on the machine, or within 1 GB of a limit of the jobs' slice or one
 * above it. The kernel also counts disk throttling (blk-iocost) as a memory stall, so a stall
 * alone doesn't show that a job lacks memory.
 */
function memoryShort(machine: Machine, parent: string): boolean {
  return memAvailableKb(machine.proc) < SHORT_KB || chainRoomKb(machine, parent) < GB;
}

/**
 * Whether a slice has room for `kb` more: its memory full-stall avg10 is under `maxStall` or
 * memory isn't short, and `kb` fits under every limit of the jobs' slice and the slices above it.
 * systemd-oomd kills on the stall that starts at MemoryHigh, long before MemoryMax or the machine
 * run out. Reserve 512 MB under MemoryMax for the wrapper host's guard. True when the slice isn't
 * running.
 */
function sliceHasRoom(machine: Machine, slice: string, kb: number, maxStall: number): boolean {
  const group = shown(machine, "ControlGroup", slice);
  if (group === "") return true;
  const dir = join(machine.cgroup, group);
  const full = Math.floor(
    Number(/^full .*avg10=([\d.]+)/m.exec(cgroupFile(dir, "memory.pressure") ?? "")?.[1]),
  );
  if (full >= maxStall && memoryShort(machine, dir)) return false;
  const reserveKb = resourcesOf(machine.env) === undefined ? 0 : 512 * 1024;
  const freeKb = roomKb(dir, "memory.max");
  return (
    freeKb >= reserveKb &&
    freeKb + idleCacheKb(dir) >= kb + reserveKb &&
    chainRoomKb(machine, dir) >= kb
  );
}

/**
 * Whether systemd-oomd is set to kill in a slice whose memory stall has reached its limit. It acts
 * on the stall alone, whether or not memory is short, so a job that starts above the limit is
 * killed within seconds.
 */
function oomdWouldKill(machine: Machine, slice: string): boolean {
  const show = (property: string): string => shown(machine, property, slice);
  if (show("ManagedOOMMemoryPressure") !== "kill") return false;
  const group = show("ControlGroup");
  const own = show("ManagedOOMMemoryPressureLimit");
  // An empty answer is a lookup that failed, and then nothing is known about the limit.
  if (group === "" || own === "") return false;
  // systemd gives the unit's limit as a share of 2^32. 0 is its default and means the limit of
  // oomd.conf, which only systemd-oomd reports once its drop-in files are applied.
  const fromDaemon = (): number => {
    const told = spawnSync(machine.oomctl, { encoding: "utf8", env: runtimeEnv(machine) });
    return Number(/^Default Memory Pressure Limit: ([\d.]+)%/m.exec(told.stdout ?? "")?.[1]);
  };
  const limit = Number(own) > 0 ? (Number(own) / 2 ** 32) * 100 : fromDaemon();
  // Without a known limit there is nothing to wait for: a guessed default could hold a retry back.
  if (!(limit > 0)) return false;
  const pressure = cgroupFile(join(machine.cgroup, group), "memory.pressure") ?? "";
  return Number(/^full .*avg10=([\d.]+)/m.exec(pressure)?.[1]) >= limit;
}

/** Half the stall at which the wrapper host's guard kills, so jobs stop joining before it starts. */
const ADMIT_STALL = 10;

/**
 * Whether one more job would join others while the slice they share stalls for lack of memory or
 * has less room than the job's lane needs. A job with no other beside it still starts: a shortage
 * the agents cause themselves would otherwise stop the queue. A job without a scope never enters
 * the slice.
 */
export function crowdsStall(lane: Job["lane"], running: Job[], machine: Machine): boolean {
  return (
    !machine.env.FLEETJOBS_NO_SCOPE &&
    running.some((j) => slotLane(j) !== undefined) &&
    !sliceHasRoom(machine, parentSlice(machine.env), needGb(lane) * GB, ADMIT_STALL)
  );
}

export interface LocalRun {
  done: Promise<{ exit: number; attempts: Job["attempts"]; timedOut: boolean }>;
  /** Stops the job: TERM to every process of its scope, KILL after `killAfterMs`. */
  stop(): void;
}

/**
 * Runs the job here, in its own scope and under its time limit. A job killed for memory exits
 * 137, is retried once when memory frees up, and after a second kill goes to the night queue.
 * `say` receives fleetjobs' own lines for the job's stderr.
 */
export function runLocal(
  job: Job,
  machine: Machine,
  say: (line: string) => void,
  onRun?: (startedAt: number | undefined, pid?: number, scope?: string) => Promise<void>,
): LocalRun {
  let stopped = false;
  let child: ChildProcess | undefined;
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (child?.pid === undefined || child.exitCode !== null) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The whole group already ended.
    }
  };
  // A failed bus query cannot tell us whether descendants still hold a lock or port.
  const emptied = async (unit: string, deadline: number): Promise<void> => {
    let remaining = deadline - Date.now();
    while (remaining > 0) {
      if (scopeActive(machine, unit, Math.min(1000, remaining)) === false) return;
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
      remaining = deadline - Date.now();
    }
  };
  let terminate: (() => void) | undefined;
  const stop = (): void => {
    stopped = true;
    terminate?.();
  };

  const once = (scope: Scope | undefined): Promise<{ exit: number; timedOut: boolean }> =>
    new Promise((resolve) => {
      const [command, ...args] = [...(scope?.prefix ?? []), ...job.argv];
      let timedOut = false;
      let deadline = 0;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      // A timeout, setsid or browser can leave the process group but stays in the scope.
      const signalJob = (signal: NodeJS.Signals): void => {
        if (scope === undefined || !signalScope(machine, scope.unit, signal, machine.killAfterMs))
          signalGroup(signal);
      };
      terminate = () => {
        if (escalation !== undefined) return;
        deadline = Date.now() + 2 * machine.killAfterMs;
        escalation = setTimeout(() => signalJob("SIGKILL"), machine.killAfterMs).unref();
        signalJob("SIGTERM");
      };
      const limit =
        job.max > 0
          ? setTimeout(() => {
              timedOut = true;
              terminate?.();
            }, job.max * 1000)
          : undefined;
      child = spawn(command!, args, {
        cwd: job.cwd,
        env:
          scope === undefined ? { ...machine.env, FLEETJOBS_JOB_ID: job.id } : runtimeEnv(machine),
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(limit);
        say(`${job.argv[0]}: ${error.message}`);
        resolve({ exit: error.code === "ENOENT" ? 127 : 126, timedOut });
      });
      child.on("exit", async (code, signal) => {
        clearTimeout(limit);
        terminate = undefined;
        if (scope !== undefined && escalation !== undefined) {
          await emptied(scope.unit, deadline);
          clearTimeout(escalation);
        }
        const exit = code ?? 128 + constants.signals[signal!];
        resolve({ exit: timedOut ? (signal === "SIGKILL" ? 137 : TIMEOUT_EXIT) : exit, timedOut });
      });
    });

  const done = (async () => {
    const attempts: Job["attempts"] = [];
    const stamp = Math.floor(Date.now() / 1000);
    let scope = scopeFor(machine, `fleetjobs-${process.pid}-${stamp}.scope`);
    let exit = CANCELLED;
    let timedOut = false;
    for (const attempt of [1, 2]) {
      if (stopped) break;
      const started = Date.now();
      const running = once(scope);
      void onRun?.(started / 1000, child?.pid, scope?.unit);
      const result = await running;
      exit = stopped ? CANCELLED : result.exit;
      const seconds = (Date.now() - started) / 1000;
      timedOut = result.timedOut;
      await onRun?.(undefined);
      const oom =
        scope !== undefined && exit !== 0 && !stopped
          ? await oomKilled(machine, scope.unit)
          : undefined;
      attempts.push({
        where: "local",
        exit: oom === undefined ? exit : OOM_EXIT,
        seconds,
        ...(oom === undefined ? (stopped ? { why: "cancelled" } : {}) : { why: "oom" }),
      });
      if (oom === undefined) {
        // The lines above announced a retry, so the caller reads here how it ended.
        if (attempt === 2 && !stopped)
          say(
            exit === 0
              ? "the retry passed."
              : `the retry exited ${exit}, and nothing reports a memory kill this time, so that is the job's result.`,
          );
        if (result.timedOut) {
          const busy = busyText(machine.proc);
          say(
            `stopped after ${duration(job.max)} because FLEETJOBS_MAX is ${job.max}s. ${
              busy === undefined
                ? "If it needs longer, rerun with a higher FLEETJOBS_MAX; if it hung, find out why."
                : `This machine showed pressure lately (${busy}), so the job may only have been slow: rerun it with FLEETJOBS_MAX=${job.max * 2}. If it stops again at a quieter time, find out why it hangs.`
            }`,
          );
        }
        break;
      }
      exit = OOM_EXIT;
      say(
        `exit 137: Slimbook ran short of memory, and ${oom.by} killed this job (peak ${Math.round(oom.peakKb / 1024)} MB). Your session was not touched.`,
      );
      // A dev server or watcher killed for memory is not retried: it ran outside the queue before.
      if (isServer(job.argv)) break;
      if (machine.env.FLEETJOBS_NIGHT_RUN !== undefined) {
        say("FLEETJOBS_NIGHT_RUN is set, so it is not retried or queued for the night.");
        break;
      }
      if (attempt === 1 && (await waitForMemory(oom.peakKb))) {
        scope = scopeFor(machine, `fleetjobs-${process.pid}-${stamp}-retry.scope`);
        say("retrying now.");
        continue;
      }
      if (stopped) break;
      const why =
        attempt === 1
          ? "was killed for memory, and memory did not free up for a retry"
          : "was killed for memory twice";
      let id: string;
      try {
        id = await addNight(join(machine.storeDir, "night"), job, machine.env);
      } catch (error) {
        say(
          `not retrying again: it ${why}, and it could not be queued for tonight (${error instanceof Error ? error.message : String(error)}).`,
        );
        break;
      }
      say(`not retrying again. Queued for tonight as ${id}: it runs at 02:30 unless rejected.`);
      say(
        `tell Maxi that \`${job.argv.join(" ")}\` in ${job.cwd} ${why}, and that it runs tonight unless he rejects it.`,
      );
      say(`  fj night reject ${id}    (he says no)`);
      say(`  fj night accept ${id}    (he says yes; it runs either way)`);
      say(`  fj night show ${id}      (tomorrow: its state and output)`);
      say("a job that must not run later: start it with FLEETJOBS_NIGHT_RUN=1.");
      break;
    }
    return { exit, attempts, timedOut };
  })();

  /**
   * Waits up to FLEETJOBS_OOM_WAIT seconds (default 180) until the killed job's peak plus 2 GB is free
   * (at least what the lane needs, at most 12 GB), nothing stalls for lack of it, on the host or
   * in the slice above fleetjobs', and that slice's stall is under the limit systemd-oomd kills at.
   */
  async function waitForMemory(peakKb: number): Promise<boolean> {
    const wait = Number(machine.env.FLEETJOBS_OOM_WAIT ?? 180);
    const floor = needGb(job.lane) * GB;
    const need = Math.min(Math.max(peakKb + 2 * GB, floor), 12 * GB);
    say(
      `retrying it once, as soon as ${Math.round(need / GB)} GB are free and nothing stalls for lack of memory (up to ${duration(wait)}).`,
    );
    for (const until = Date.now() + wait * 1000; Date.now() < until && !stopped;) {
      const available = memAvailableKb(machine.proc);
      if (
        available >= need &&
        (available >= SHORT_KB || pressure(machine.proc, "memory", "full") < 5) &&
        sliceHasRoom(machine, parentSlice(machine.env), peakKb, 5) &&
        !oomdWouldKill(machine, parentSlice(machine.env))
      )
        return true;
      await sleep(machine.pollMs);
    }
    say("memory did not free up in time.");
    return false;
  }

  return { done, stop };
}
