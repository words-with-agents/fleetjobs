// Runs `schedule()` over the jobs of a log, as if they had arrived again, and compares the waits it
// gives with the waits the log recorded.
import { HALF_LIFE, schedule, SLOTS } from "./policy.ts";
import type { LoggedJob, Logs } from "./log.ts";
import { JOB_SCHEMA, type Job, type Policy, type QueueState } from "./schema.ts";

export const REPLAY_SCHEMA = "fleetjobs/replay@1";

export interface ReplayOptions {
  policy: Policy;
  /** First and last day to replay, `YYYY-MM-DD` in local time, by the day a job ended. */
  from?: string;
  to?: string;
  /** Hosts the `default` policy may use. `bash` places remote jobs where the log says they ran. */
  hosts?: { name: string; slots: number }[];
}

export interface LaneStats {
  jobs: number;
  /** Seconds. */
  total: number;
  p50: number;
  p90: number;
  max: number;
}

interface Lanes<T> {
  heavy: T;
  light: T;
}

export interface ReplayReport {
  schema: typeof REPLAY_SCHEMA;
  policy: Policy;
  from: string;
  to: string;
  /** What the parser read in the window, for checking against the log itself. */
  parsed: { jobs: number; exit75: number; waited: number; ran: number; unparsed: number };
  assumptions: {
    /** Per slot, the hours the log shows it empty while jobs of its lane waited. */
    heldHours: Record<string, number>;
    hosts: { name: string; slots: number; speed: number; syncSeconds: number }[];
  };
  lanes: Lanes<{ logged: LaneStats; simulated: LaneStats }>;
  days: { day: string; logged: Lanes<number>; simulated: Lanes<number> }[];
}

/** A job of the log as the simulation runs it. Times are epoch seconds. */
interface Sim {
  job: Job;
  logged: LoggedJob;
  arrival: number;
  /** How long it runs on Slimbook. */
  local: number;
  /** Where the log says it ran when that was another machine. */
  host?: string;
  /** A job that gave up leaves the queue after its logged wait, and runs for 0 s if it starts first. */
  deadline?: number;
  start?: number;
  end?: number;
}

function day(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

function stats(waits: number[]): LaneStats {
  const sorted = [...waits].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
  return {
    jobs: sorted.length,
    total: Math.round(sorted.reduce((sum, w) => sum + w, 0)),
    p50: Math.round(at(0.5)),
    p90: Math.round(at(0.9)),
    max: Math.round(sorted.at(-1) ?? 0),
  };
}

type Span = [number, number];

function union(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [start, end] of spans.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** The parts of `a` outside `b`; both merged and sorted. */
function subtract(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  let j = 0;
  for (const [start, end] of a) {
    let from = start;
    while (j < b.length && b[j]![1] <= from) j++;
    for (let k = j; k < b.length && b[k]![0] < end; k++) {
      if (b[k]![0] > from) out.push([from, b[k]![0]]);
      from = Math.max(from, b[k]![1]);
    }
    if (from < end) out.push([from, end]);
  }
  return out;
}

/** The span holding `t`, if any. */
function spanAt(spans: Span[], t: number): Span | undefined {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]![0] <= t) lo = mid + 1;
    else hi = mid;
  }
  const span = spans[lo - 1];
  return span && t < span[1] ? span : undefined;
}

/**
 * When each local slot could take a job. The log records no pressure, memory or plain `flock`
 * callers, but while jobs waited, a free slot that could take one was taken within a second. So
 * a slot the log shows empty while jobs of its lane waited was held by something the log doesn't
 * name, and the replay holds it too. A slot counts from the first job the log shows in it.
 */
class Capacity {
  readonly held = new Map<string, Span[]>();
  readonly heldHours: Record<string, number> = {};

  constructor(jobs: readonly LoggedJob[]) {
    const waiting = (lane: Job["lane"]) =>
      union(
        jobs
          .filter((job) => job.lane === lane)
          .map((job) => [
            job.end - job.ran - job.waited,
            job.slot === "none" ? job.end : job.end - job.ran,
          ]),
      );
    const lanes = { heavy: waiting("heavy"), light: waiting("light") };
    for (const slot of [...SLOTS.heavy, SLOTS.idle, SLOTS.light, SLOTS.lightExtra]) {
      const used = union(
        jobs.filter((job) => job.slot === slot).map((job) => [job.end - job.ran, job.end]),
      );
      const gaps = subtract(lanes[slot.startsWith("light") ? "light" : "heavy"], used);
      this.heldHours[slot] = Math.round(gaps.reduce((sum, [a, b]) => sum + b - a, 0) / 360) / 10;
      this.held.set(slot, union([[-Infinity, used[0]?.[0] ?? Infinity], ...gaps]));
    }
  }

  /** Stand-in jobs for the slots held at `t`. */
  holders(t: number): Job[] {
    return [...this.held].flatMap(([slot, spans]) =>
      spanAt(spans, t) === undefined
        ? []
        : [
            {
              schema: JOB_SCHEMA,
              id: `held ${slot}`,
              key: `held ${slot}`,
              cwd: "",
              argv: [],
              lane: slot.startsWith("light") ? "light" : "heavy",
              class: "normal",
              worktree: "",
              max: 0,
              remote: "never",
              state: "running",
              submittedAt: t * 1000,
              startedAt: t * 1000,
              where: "local",
              slot,
              owner: { pid: 0, start: 0 },
              attempts: [],
            } satisfies Job,
          ],
    );
  }

  /** The next moment after `t` a held slot frees. */
  nextFree(t: number): number {
    let soonest = Infinity;
    for (const spans of this.held.values()) {
      const span = spanAt(spans, t);
      if (span) soonest = Math.min(soonest, span[1]);
    }
    return soonest;
  }
}

/** The words of a command without the values of test-name and message flags. */
function words(command: string): string[] {
  const out: string[] = [];
  let skip = false;
  for (const word of command.split(/\s+/)) {
    if (skip) skip = false;
    else if (["-t", "--testNamePattern", "-g", "--grep", "-m", "--message"].includes(word))
      skip = true;
    else out.push(word.slice(word.lastIndexOf("/") + 1));
  }
  return out;
}

const stays =
  /^(install|i|add|remove|rm|update|up|upgrade|link|unlink|dlx|create|init|publish|deploy|release|changeset|dev|serve|preview|start|watch|--watch|-w|playwright|cypress|.*e2e.*|docker|docker-compose|wrangler|migrate|db:.*|prisma|drizzle-kit)$/;
const travels =
  /^(tsc|vue-tsc|tsgo|typecheck|type-check|typecheck:.*|vitest|test|test:.*|lint|lint:.*|eslint|oxlint|biome|knip|build|build:.*|pack|generate|check|check:.*|--noEmit|.*#(build|test|typecheck|lint|check)|.*typecheck.*\.(mjs|js|ts))$/;

/** The bash heavy's rule for commands that may run on a mirror: builds, tests, typechecks, lint. */
function offloadable(command: string): boolean {
  const list = words(command);
  return !list.some((w) => stays.test(w)) && list.some((w) => travels.test(w));
}

/** Recent run times of each command and of each family (same directory, same first three words). */
class History {
  private byKey = new Map<string, { end: number; ran: number }[]>();
  private byFamily = new Map<string, { end: number; ran: number }[]>();

  constructor(jobs: readonly LoggedJob[]) {
    for (const job of [...jobs].sort((a, b) => a.end - b.end)) {
      const entry = { end: job.end, ran: job.ran };
      push(this.byKey, `${job.cwd}: ${job.command}`, entry);
      push(this.byFamily, family(job), entry);
    }
  }

  /** The median of the last five runs that ended before `at`, as the bash heavy takes it. */
  estimate(job: LoggedJob, at: number): { own?: number; family?: number } {
    return {
      own: lastFive(this.byKey.get(`${job.cwd}: ${job.command}`), at),
      family: lastFive(this.byFamily.get(family(job)), at),
    };
  }
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function family(job: LoggedJob): string {
  return `${job.cwd}: ${job.command.split(" ").slice(0, 3).join(" ")}`;
}

function lastFive(
  list: { end: number; ran: number }[] | undefined,
  at: number,
): number | undefined {
  if (!list) return undefined;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.end < at) lo = mid + 1;
    else hi = mid;
  }
  return median(list.slice(Math.max(0, lo - 5), lo).map((e) => e.ran));
}

/**
 * The bash heavy's classes: short at 30 s or less, long at 15 minutes or more (heavy lane only).
 * Without any history a raised HEAVY_MAX made a job long; the log doesn't record HEAVY_MAX, but a
 * job that ran past the default 1200 s had it raised.
 */
function classify(job: LoggedJob, est: { own?: number; family?: number }): Job["class"] {
  if (est.own !== undefined && est.own <= 30) return "short";
  if (job.lane !== "heavy") return "normal";
  const long = est.own ?? est.family;
  if (long === undefined) return job.ran > 1200 ? "long" : "normal";
  return long >= 900 ? "long" : "normal";
}

/** Each remote run's copy time, matched to its heavy.log line by command and end time. */
function syncTimes(logs: Logs): Map<LoggedJob, number> {
  const byKey = new Map<string, { end: number; sync: number }[]>();
  for (const run of logs.remote) push(byKey, `${run.cwd}: ${run.command}`, run);
  const out = new Map<LoggedJob, number>();
  for (const job of logs.jobs) {
    if (!job.slot.startsWith("remote-")) continue;
    const match = byKey
      .get(`${job.cwd}: ${job.command}`)
      ?.find((run) => Math.abs(run.end - job.end) <= 5);
    if (match) out.set(job, match.sync);
  }
  return out;
}

/** Slimbook's speed over a host's: per command that passed in both places, local run time over remote run time without the copy. */
function speedOf(host: string, jobs: readonly LoggedJob[], sync: Map<LoggedJob, number>): number {
  const local = new Map<string, number[]>();
  const remote = new Map<string, number[]>();
  for (const job of jobs) {
    if (job.exit !== 0) continue;
    const key = `${job.cwd}: ${job.command}`;
    if (job.slot === `remote-${host}`) {
      const s = sync.get(job);
      if (s !== undefined && job.ran - s > 0) push(remote, key, job.ran - s);
    } else if (job.slot !== "none" && !job.slot.startsWith("remote-")) push(local, key, job.ran);
  }
  const ratios: number[] = [];
  for (const [key, times] of remote) {
    const l = median(local.get(key) ?? []);
    if (l !== undefined && l > 0) ratios.push(l / median(times)!);
  }
  return median(ratios) ?? 1;
}

/** When each host could take jobs, from the probes: down or short of memory or disk keeps it out; CPU pressure was heavy's own jobs. */
function availability(logs: Logs, host: string): (t: number) => boolean {
  const changes = logs.probes
    .filter((p) => p.host === host)
    .map((p) => ({ at: p.at, ok: p.state === "ok" || p.detail.startsWith("CPU pressure") }))
    .sort((a, b) => a.at - b.at);
  return (t) => {
    let lo = 0;
    let hi = changes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (changes[mid]!.at <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 || changes[lo - 1]!.ok;
  };
}

export function replay(logs: Logs, options: ReplayOptions): ReplayReport {
  const { policy } = options;
  const capacity = new Capacity(logs.jobs);
  const days = [...new Set(logs.jobs.map((job) => day(job.end)))].sort();
  const from = options.from ?? days[0] ?? "";
  const to = options.to ?? days.at(-1) ?? "";
  const window = logs.jobs.filter((job) => day(job.end) >= from && day(job.end) <= to);
  const history = new History(logs.jobs);
  const sync = syncTimes(logs);
  const remoteWorktrees = new Set(
    logs.jobs.filter((job) => job.slot.startsWith("remote-")).map((job) => job.worktree),
  );
  const hosts = (policy === "default" ? (options.hosts ?? []) : []).map((h) => {
    const syncs = window
      .filter((job) => job.slot === `remote-${h.name}`)
      .flatMap((job) => {
        const s = sync.get(job);
        return s === undefined ? [] : [s];
      });
    return {
      ...h,
      speed: speedOf(h.name, logs.jobs, sync),
      syncSeconds: median(syncs) ?? 0,
      up: availability(logs, h.name),
    };
  });
  const medianSync = median([...sync.values()]) ?? 0;
  const confirms = new Map<string, number[]>();
  for (const c of logs.confirms) push(confirms, `${c.cwd}: ${c.command}`, c.at);

  const sims: Sim[] = window.map((logged, i) => {
    const arrival = logged.end - logged.ran - logged.waited;
    const est = history.estimate(logged, arrival);
    const host = logged.slot.startsWith("remote-") ? logged.slot.slice(7) : undefined;
    const s = host === undefined ? 0 : (sync.get(logged) ?? medianSync);
    const speed = hosts.find((h) => h.name === host)?.speed ?? 1;
    const confirm = confirms
      .get(`${logged.cwd}: ${logged.command}`)
      ?.some((at) => Math.abs(at - logged.end) <= 3);
    const remote =
      logged.lane === "heavy" &&
      remoteWorktrees.has(logged.worktree) &&
      !logged.cwd.startsWith("/tmp") &&
      offloadable(logged.command);
    return {
      job: {
        schema: JOB_SCHEMA,
        id: String(i),
        key: `${logged.lane} ${logged.cwd}: ${logged.command}`,
        cwd: logged.cwd,
        argv: [logged.command],
        lane: logged.lane,
        class: confirm && host === undefined ? "confirm" : classify(logged, est),
        worktree: logged.worktree,
        ...(est.own === undefined ? {} : { estimate: est.own }),
        max: 0,
        remote: remote ? "auto" : "never",
        state: "queued",
        submittedAt: arrival * 1000,
        owner: { pid: 0, start: 0 },
        attempts: [],
      },
      logged,
      arrival,
      local:
        logged.slot === "none"
          ? 0
          : host === undefined
            ? logged.ran
            : Math.max(0, logged.ran - s) * speed,
      ...(host === undefined ? {} : { host }),
      ...(logged.slot === "none" ? { deadline: arrival + logged.waited } : {}),
    };
  });
  sims.sort((a, b) => a.arrival - b.arrival);
  simulate(sims, policy, hosts, capacity);

  const lane = (l: Job["lane"]) => sims.filter((s) => s.logged.lane === l);
  const waits = (list: Sim[]) => list.map((s) => (s.start ?? s.deadline!) - s.arrival);
  const loggedWaits = (list: Sim[]) => list.map((s) => s.logged.waited);
  const perDay = new Map<string, { logged: Lanes<number>; simulated: Lanes<number> }>();
  for (const s of sims) {
    const d = day(s.logged.end);
    const entry = perDay.get(d) ?? {
      logged: { heavy: 0, light: 0 },
      simulated: { heavy: 0, light: 0 },
    };
    entry.logged[s.logged.lane] += s.logged.waited;
    entry.simulated[s.logged.lane] += (s.start ?? s.deadline!) - s.arrival;
    perDay.set(d, entry);
  }
  return {
    schema: REPLAY_SCHEMA,
    policy,
    from,
    to,
    parsed: {
      jobs: window.length,
      exit75: window.filter((job) => job.exit === 75).length,
      waited: window.reduce((sum, job) => sum + job.waited, 0),
      ran: window.reduce((sum, job) => sum + job.ran, 0),
      unparsed: logs.unparsed.length,
    },
    assumptions: {
      heldHours: capacity.heldHours,
      hosts: hosts.map(({ name, slots, speed, syncSeconds }) => ({
        name,
        slots,
        speed: Math.round(speed * 100) / 100,
        syncSeconds,
      })),
    },
    lanes: {
      heavy: { logged: stats(loggedWaits(lane("heavy"))), simulated: stats(waits(lane("heavy"))) },
      light: { logged: stats(loggedWaits(lane("light"))), simulated: stats(waits(lane("light"))) },
    },
    days: [...perDay]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([d, v]) => ({
        day: d,
        logged: v.logged,
        simulated: { heavy: Math.round(v.simulated.heavy), light: Math.round(v.simulated.light) },
      })),
  };
}

function simulate(
  sims: Sim[],
  policy: Policy,
  hosts: {
    name: string;
    slots: number;
    speed: number;
    syncSeconds: number;
    up: (t: number) => boolean;
  }[],
  capacity: Capacity,
): void {
  const byId = new Map(sims.map((s) => [s.job.id, s]));
  const queued = new Map<string, Sim>();
  const running = new Map<string, Sim>();
  // Remote jobs under `bash` start where and when the log says, outside the local queue.
  const placed: Sim[] = [];
  const usage = new Map<string, { value: number; at: number }>();
  const decayed = (w: string, t: number) => {
    const u = usage.get(w);
    return u === undefined ? 0 : u.value * 2 ** (-(t - u.at) / HALF_LIFE);
  };
  let next = 0;
  let t = sims[0]?.arrival ?? 0;
  const startJob = (s: Sim, where: string, slot: string | undefined, at: number) => {
    s.start = at;
    s.job.state = "running";
    s.job.startedAt = at * 1000;
    s.job.where = where;
    if (slot === undefined) delete s.job.slot;
    else s.job.slot = slot;
    const host = hosts.find((h) => h.name === where);
    const seconds =
      s.deadline !== undefined
        ? 0
        : where === "local"
          ? s.local
          : s.host === where
            ? s.logged.ran
            : (host?.syncSeconds ?? 0) + s.local / (host?.speed ?? 1);
    s.end = at + seconds;
    running.set(s.job.id, s);
  };

  while (next < sims.length || queued.size > 0 || running.size > 0 || placed.length > 0) {
    for (const [id, s] of running) {
      if (s.end! > t) continue;
      running.delete(id);
      s.job.state = "done";
      if (s.job.where === "local" && s.job.slot !== undefined && s.job.slot.startsWith("heavy-")) {
        const w = s.job.worktree;
        usage.set(w, { value: decayed(w, s.end!) + (s.end! - s.start!), at: s.end! });
      }
    }
    while (next < sims.length && sims[next]!.arrival <= t) {
      const s = sims[next++]!;
      if (policy === "bash" && s.host !== undefined) placed.push(s);
      else queued.set(s.job.id, s);
    }
    for (let i = placed.length - 1; i >= 0; i--) {
      const s = placed[i]!;
      if (s.arrival + s.logged.waited > t) continue;
      placed.splice(i, 1);
      startJob(s, s.host!, undefined, s.arrival + s.logged.waited);
    }
    if (queued.size > 0) {
      const jobs = [...queued.values()].map((s) => s.job);
      const state: QueueState = {
        now: t * 1000,
        queued: jobs,
        running: [...[...running.values()].map((s) => s.job), ...capacity.holders(t)],
        usage: Object.fromEntries(jobs.map((j) => [j.worktree, decayed(j.worktree, t)])),
        // Slots short of memory or pressure are held by `capacity` instead.
        local: { memAvailableKb: Number.MAX_SAFE_INTEGER, idle: true, lightRoom: true },
        hosts: hosts.map((h) => ({
          name: h.name,
          slots: h.slots,
          running: [...running.values()].filter((s) => s.job.where === h.name).length,
          ...(h.up(t) ? {} : { busy: "down or short of memory or disk" }),
          syncSeconds: h.syncSeconds,
          speed: h.speed,
        })),
      };
      for (const decision of schedule(state, policy)) {
        if (!("start" in decision)) continue;
        const s = byId.get(decision.id)!;
        queued.delete(decision.id);
        startJob(s, decision.start, decision.slot, t);
      }
      for (const [id, s] of queued)
        if (s.deadline !== undefined && s.deadline <= t) queued.delete(id);
    }
    // The next moment anything can change.
    let soonest = Infinity;
    if (next < sims.length) soonest = sims[next]!.arrival;
    for (const s of running.values()) soonest = Math.min(soonest, s.end!);
    for (const s of placed) soonest = Math.min(soonest, s.arrival + s.logged.waited);
    for (const s of queued.values())
      if (s.deadline !== undefined) soonest = Math.min(soonest, s.deadline);
    // With jobs waiting, a held slot freeing or a running job turning long can start one.
    if (queued.size > 0)
      soonest = Math.min(soonest, capacity.nextFree(t), (Math.floor(t / 60) + 1) * 60);
    if (soonest === Infinity) break;
    t = Math.max(soonest, t);
  }
}

function change(simulated: number, logged: number): string {
  if (logged === 0) return "";
  const percent = Math.round(((simulated - logged) / logged) * 100);
  return ` (${percent >= 0 ? "+" : ""}${percent}%)`;
}

function laneLine(
  name: string,
  { logged, simulated }: { logged: LaneStats; simulated: LaneStats },
): string {
  const s = (x: LaneStats) => `${x.total} s, p50 ${x.p50} s, p90 ${x.p90} s, max ${x.max} s`;
  return `${name} (${logged.jobs} jobs): logged ${s(logged)}; simulated ${s(simulated)}${change(simulated.total, logged.total)}`;
}

/** The report as text, one fact per line. */
export function replayText(report: ReplayReport): string {
  const { parsed, assumptions } = report;
  const lines = [
    `Replayed ${parsed.jobs} jobs that ended ${report.from} to ${report.to} under the ${report.policy} policy.`,
    `Parsed: ${parsed.jobs} jobs, ${parsed.exit75} exit 75, ${parsed.waited} s waited, ${parsed.ran} s ran, ${parsed.unparsed} unparsed lines.`,
    laneLine("heavy", report.lanes.heavy),
    laneLine("light", report.lanes.light),
    `Slots held by something the log doesn't name (hours): ${Object.entries(assumptions.heldHours)
      .map(([slot, hours]) => `${slot} ${hours}`)
      .join(", ")}.`,
    ...assumptions.hosts.map(
      (h) =>
        `${h.name}: ${h.slots} slots, ${h.speed} times Slimbook's speed, ${h.syncSeconds} s to copy.`,
    ),
    "Wait per day in seconds, logged / simulated:",
    ...report.days.map(
      (d) =>
        `${d.day} heavy ${d.logged.heavy} / ${d.simulated.heavy}, light ${d.logged.light} / ${d.simulated.light}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}
