// Runs `schedule()` over the jobs of the job log, as if they had arrived again, and compares the
// waits it gives with the waits the log recorded.
import { expectedEnd, HALF_LIFE, schedule, SLOTS } from "./policy.ts";
import type { LoggedJob, Logs } from "./log.ts";
import { JOB_SCHEMA, type Job, type QueueState } from "./schema.ts";

export const REPLAY_SCHEMA = "fleetjobs/replay@2";

export interface ReplayOptions {
  /** First and last day to replay, `YYYY-MM-DD` in local time, by the day a job ended. */
  from?: string;
  to?: string;
  /** Hosts the scheduler may use besides this machine. */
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
  from: string;
  to: string;
  /** What the parser read in the window, for checking against the log itself. */
  parsed: {
    jobs: number;
    slotless: number;
    exit75: number;
    waited: number;
    ran: number;
    unparsed: number;
  };
  assumptions: {
    /** Per slot, the hours the log shows it empty while jobs of its lane waited. */
    heldHours: Record<string, number>;
    /** `speed` counts the copy to the host, which the log records as part of the run. */
    hosts: { name: string; slots: number; speed: number }[];
  };
  lanes: Lanes<{ logged: LaneStats; simulated: LaneStats }>;
  /** Queued jobs with no simulated start or recorded queue deadline, excluded from simulated waits. */
  unplaced: Lanes<number>;
  days: { day: string; logged: Lanes<number>; simulated: Lanes<number> }[];
}

/** A job of the log as the simulation runs it. Times are epoch seconds. */
interface Sim {
  job: Job;
  logged: LoggedJob;
  arrival: number;
  /** How long it runs on this machine. */
  local: number;
  /** Where the log says it ran when that was another machine. */
  host?: string;
  /** A job that gave up leaves the queue after its logged wait, and runs for 0 s if it starts first. */
  deadline?: number;
  start?: number;
  end?: number;
}

interface DayRange {
  start: number;
  end: number;
  label: string;
}

function createDayFormatter(): (seconds: number) => string {
  const ranges: DayRange[] = [];
  let last: DayRange | undefined;
  return (seconds: number): string => {
    if (last !== undefined && seconds >= last.start && seconds < last.end) return last.label;
    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i]!;
      if (seconds >= range.start && seconds < range.end) {
        last = range;
        return range.label;
      }
    }
    const d = new Date(seconds * 1000);
    const year = d.getFullYear();
    const month = d.getMonth();
    const date = d.getDate();
    const m = month + 1;
    const label = `${year}-${m < 10 ? "0" : ""}${m}-${date < 10 ? "0" : ""}${date}`;
    const start = new Date(year, month, date).getTime() / 1000;
    const end = new Date(year, month, date + 1).getTime() / 1000;
    const range: DayRange = { start, end, label };
    if (seconds >= start && seconds < end) {
      ranges.push(range);
      last = range;
    }
    return label;
  };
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
 * When each local slot could take a job. The log records no pressure or memory, but while jobs
 * waited, a free slot that could take one was taken within a second. So a slot the log shows
 * empty while jobs of its lane waited was held by something the log doesn't name, and the replay
 * holds it too. A slot counts from the first job the log shows in it.
 */
class Capacity {
  readonly held = new Map<string, Span[]>();
  readonly heldEntries: [string, Span[], Job["lane"]][];
  readonly heldHours: Record<string, number> = {};

  constructor(jobs: readonly LoggedJob[]) {
    const heavyWaiting: Span[] = [];
    const lightWaiting: Span[] = [];
    const slotSpans = new Map<string, Span[]>();
    const allSlots = [...SLOTS.heavy, SLOTS.idle, SLOTS.light, SLOTS.lightExtra];
    for (const slot of allSlots) slotSpans.set(slot, []);
    for (const job of jobs) {
      const arrival = job.end - job.ran - job.waited;
      const waitEnd = job.slot === "none" ? job.end : job.end - job.ran;
      if (waitEnd > arrival) {
        (job.lane === "light" ? lightWaiting : heavyWaiting).push([arrival, waitEnd]);
      }
      const list = slotSpans.get(job.slot);
      if (list !== undefined && job.ran > 0) list.push([job.end - job.ran, job.end]);
    }
    const heavy = union(heavyWaiting);
    const light = union(lightWaiting);
    this.heldEntries = [];
    for (const slot of allSlots) {
      const used = union(slotSpans.get(slot)!);
      const lane: Job["lane"] = slot.startsWith("light") ? "light" : "heavy";
      const gaps = subtract(lane === "light" ? light : heavy, used);
      this.heldHours[slot] = Math.round(gaps.reduce((sum, [a, b]) => sum + b - a, 0) / 360) / 10;
      const spans = union([[-Infinity, used[0]?.[0] ?? Infinity], ...gaps]);
      this.held.set(slot, spans);
      this.heldEntries.push([slot, spans, lane]);
    }
  }

  /** Replay ignores wait decisions, so it only needs the scheduler when a queued job has a free place. */
  blocked(
    t: number,
    running: Map<string, Sim>,
    hosts: readonly { name: string; slots: number }[],
    hasLight: boolean,
    hasHeavy: boolean,
    hasShortHeavy: boolean,
    hasRemoteHeavy: boolean,
  ): boolean {
    const nowMs = t * 1000;
    let heavyBusy = 0;
    let light1Busy = false;
    let light2Busy = false;
    for (const { job } of running.values()) {
      // With a zero estimate, the scheduler can reuse a slot even while another job holds it.
      if (expectedEnd(job, nowMs) <= nowMs) return false;
      if (job.where === "local") {
        if (job.slot === SLOTS.light) light1Busy = true;
        else if (job.slot === SLOTS.lightExtra) light2Busy = true;
        else if (job.slot === "heavy-1") heavyBusy |= 1;
        else if (job.slot === "heavy-2") heavyBusy |= 2;
        else if (job.slot === SLOTS.idle) heavyBusy |= 4;
      }
    }
    if (hasRemoteHeavy && hosts.length > 0) {
      for (const h of hosts) {
        let onHost = 0;
        for (const { job } of running.values()) if (job.where === h.name) onHost++;
        if (onHost < h.slots) return false;
      }
    }
    const isHeld = (slot: string) => {
      const spans = this.held.get(slot);
      return spans !== undefined && spanAt(spans, t) !== undefined;
    };
    const light1Free = !light1Busy && !isHeld(SLOTS.light);
    if (hasLight) {
      if (light1Free) return false;
      if (!light2Busy && !isHeld(SLOTS.lightExtra)) return false;
    }
    if (hasHeavy) {
      if ((heavyBusy & 1) === 0 && !isHeld("heavy-1")) return false;
      if ((heavyBusy & 2) === 0 && !isHeld("heavy-2")) return false;
      if ((heavyBusy & 4) === 0 && !isHeld(SLOTS.idle)) return false;
      if (hasShortHeavy && !hasLight && light1Free) return false;
    }
    return true;
  }

  /** Stand-in jobs for the slots held at `t`. */
  holders(t: number): Job[] {
    const nowMs = t * 1000;
    const out: Job[] = [];
    for (const [slot, spans, lane] of this.heldEntries) {
      const span = spanAt(spans, t);
      if (span === undefined) continue;
      out.push({
        schema: JOB_SCHEMA,
        id: `held ${slot}`,
        key: `held ${slot}`,
        cwd: "",
        argv: [],
        lane,
        class: "normal",
        worktree: "",
        max: 0,
        ...(span[1] === Infinity ? { estimate: Infinity } : {}),
        remote: "never",
        state: "running",
        submittedAt: nowMs,
        startedAt: nowMs,
        where: "local",
        slot,
        owner: { pid: 0, start: 0 },
        attempts: [],
      });
    }
    return out;
  }

  /** The next moment after `t` a held slot frees. */
  nextFree(t: number): number {
    let soonest = Infinity;
    for (const [, spans] of this.heldEntries) {
      const span = spanAt(spans, t);
      if (span && span[1] < soonest) soonest = span[1];
    }
    return soonest;
  }
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** This machine's speed over a host's: per command that passed in both places, local run time over remote run time. */
function speedOf(host: string, jobs: readonly LoggedJob[]): number {
  const local = new Map<string, number[]>();
  const remote = new Map<string, number[]>();
  for (const job of jobs) {
    if (job.exit !== 0 || job.slot === "none" || job.slot === "slotless") continue;
    const key = `${job.cwd}: ${job.command}`;
    if (job.slot === `remote-${host}`) push(remote, key, job.ran);
    else if (!job.slot.startsWith("remote-")) push(local, key, job.ran);
  }
  const ratios: number[] = [];
  for (const [key, times] of remote) {
    const l = median(local.get(key) ?? []);
    const r = median(times)!;
    if (l !== undefined && l > 0 && r > 0) ratios.push(l / r);
  }
  return median(ratios) ?? 1;
}

export function replay(logs: Logs, options: ReplayOptions = {}): ReplayReport {
  const day = createDayFormatter();
  const capacity = new Capacity(logs.jobs.filter((job) => job.slot !== "slotless"));
  const jobDays = logs.jobs.map((job) => day(job.end));
  const days = [...new Set(jobDays)].sort();
  const from = options.from ?? days[0] ?? "";
  const to = options.to ?? days.at(-1) ?? "";
  const window: LoggedJob[] = [];
  const windowDays: string[] = [];
  for (let i = 0; i < logs.jobs.length; i++) {
    const d = jobDays[i]!;
    if (d >= from && d <= to) {
      window.push(logs.jobs[i]!);
      windowDays.push(d);
    }
  }
  const hosts = (options.hosts ?? []).map((h) => ({ ...h, speed: speedOf(h.name, logs.jobs) }));
  const hostSpeeds = new Map(hosts.map((h) => [h.name, h.speed]));

  const sims: (Sim & { day: string })[] = [];
  for (let i = 0; i < window.length; i++) {
    const logged = window[i]!;
    if (logged.slot === "slotless") continue;
    const arrival = logged.end - logged.ran - logged.waited;
    const host = logged.slot.startsWith("remote-") ? logged.slot.slice(7) : undefined;
    const speed = host === undefined ? 1 : (hostSpeeds.get(host) ?? 1);
    sims.push({
      job: {
        schema: JOB_SCHEMA,
        id: String(sims.length),
        key: `${logged.lane} ${logged.cwd}: ${logged.command}`,
        cwd: logged.cwd,
        argv: [logged.command],
        lane: logged.lane,
        class: logged.class,
        worktree: logged.worktree,
        ...(logged.estimate === undefined ? {} : { estimate: logged.estimate }),
        max: 0,
        remote: logged.remote,
        state: "queued",
        submittedAt: arrival * 1000,
        owner: { pid: 0, start: 0 },
        attempts: [],
      },
      logged,
      day: windowDays[i]!,
      arrival,
      local: logged.slot === "none" ? 0 : logged.ran * speed,
      ...(host === undefined ? {} : { host }),
      ...(logged.slot === "none" ? { deadline: arrival + logged.waited } : {}),
    });
  }
  sims.sort((a, b) => a.arrival - b.arrival);
  simulate(sims, hosts, capacity);

  const simulatedWait = (s: Sim) => {
    const finishedWaiting = s.start ?? s.deadline;
    return finishedWaiting === undefined ? undefined : finishedWaiting - s.arrival;
  };
  const laneStats = (lane: Job["lane"]) => {
    const loggedWaits: number[] = [];
    const simWaits: number[] = [];
    for (const s of sims) {
      if (s.logged.lane !== lane) continue;
      loggedWaits.push(s.logged.waited);
      const wait = simulatedWait(s);
      if (wait !== undefined) simWaits.push(wait);
    }
    return {
      logged: stats(loggedWaits),
      simulated: stats(simWaits),
    };
  };
  const heavy = laneStats("heavy");
  const light = laneStats("light");
  const perDay = new Map<string, { logged: Lanes<number>; simulated: Lanes<number> }>();
  for (const s of sims) {
    const d = s.day;
    const entry = perDay.get(d) ?? {
      logged: { heavy: 0, light: 0 },
      simulated: { heavy: 0, light: 0 },
    };
    entry.logged[s.logged.lane] += s.logged.waited;
    const waited = simulatedWait(s);
    if (waited !== undefined) entry.simulated[s.logged.lane] += waited;
    perDay.set(d, entry);
  }
  return {
    schema: REPLAY_SCHEMA,
    from,
    to,
    parsed: {
      jobs: window.length,
      slotless: window.length - sims.length,
      exit75: window.filter((job) => job.exit === 75).length,
      waited: window.reduce((sum, job) => sum + job.waited, 0),
      ran: window.reduce((sum, job) => sum + job.ran, 0),
      unparsed: logs.unparsed.length,
    },
    assumptions: {
      heldHours: capacity.heldHours,
      hosts: hosts.map(({ name, slots, speed }) => ({
        name,
        slots,
        speed: Math.round(speed * 100) / 100,
      })),
    },
    lanes: { heavy, light },
    unplaced: {
      heavy: heavy.logged.jobs - heavy.simulated.jobs,
      light: light.logged.jobs - light.simulated.jobs,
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
  hosts: { name: string; slots: number; speed: number }[],
  capacity: Capacity,
): void {
  const queued = new Map<string, Sim>();
  const deadlines = new Map<string, number>();
  const running = new Map<string, Sim>();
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
            : s.local / (host?.speed ?? 1);
    s.end = at + seconds;
    running.set(s.job.id, s);
  };

  while (next < sims.length || queued.size > 0 || running.size > 0) {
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
      queued.set(s.job.id, s);
      if (s.deadline !== undefined) deadlines.set(s.job.id, s.deadline);
    }
    const isBlocked = () => {
      let hasLight = false;
      let hasHeavy = false;
      let hasShortHeavy = false;
      let hasRemoteHeavy = false;
      for (const { job } of queued.values()) {
        if (job.lane === "light") hasLight = true;
        else {
          hasHeavy = true;
          if (job.class === "short") hasShortHeavy = true;
          if (job.remote !== "never") hasRemoteHeavy = true;
        }
      }
      return capacity.blocked(t, running, hosts, hasLight, hasHeavy, hasShortHeavy, hasRemoteHeavy);
    };
    // Replay ignores wait decisions, so when every place a queued job could use is occupied, skip scheduling.
    let blocked = queued.size > 0 && isBlocked();
    if (queued.size > 0 && !blocked) {
      const jobs: Job[] = [];
      const usageAt: Record<string, number> = Object.create(null);
      for (const s of queued.values()) {
        jobs.push(s.job);
        const w = s.job.worktree;
        if (!Object.hasOwn(usageAt, w)) usageAt[w] = decayed(w, t);
      }
      const active: Job[] = [];
      for (const s of running.values()) active.push(s.job);
      const state: QueueState = {
        now: t * 1000,
        queued: jobs,
        running: [...active, ...capacity.holders(t)],
        usage: usageAt,
        // Slots short of memory or pressure are held by `capacity` instead.
        local: { memAvailableKb: Number.MAX_SAFE_INTEGER, idle: true, lightRoom: true },
        hosts: hosts.map((h) => {
          let count = 0;
          for (const job of active) if (job.where === h.name) count++;
          return {
            name: h.name,
            slots: h.slots,
            running: count,
            // `speed` counts the copy already.
            syncSeconds: 0,
            speed: h.speed,
          };
        }),
      };
      let startedAny = false;
      for (const decision of schedule(state)) {
        if (!("start" in decision)) continue;
        const s = queued.get(decision.id)!;
        queued.delete(decision.id);
        deadlines.delete(decision.id);
        startJob(s, decision.start, decision.slot, t);
        startedAny = true;
      }
      if (startedAny && queued.size > 0) blocked = isBlocked();
    }
    // The next moment anything can change.
    let soonest = Infinity;
    if (next < sims.length) soonest = sims[next]!.arrival;
    for (const s of running.values()) soonest = Math.min(soonest, s.end!);
    for (const [id, deadline] of deadlines) {
      if (deadline <= t) {
        queued.delete(id);
        deadlines.delete(id);
      } else soonest = Math.min(soonest, deadline);
    }
    // Only running jobs' estimated finishes can change between events, which cannot open a full local queue.
    if (queued.size > 0) {
      soonest = Math.min(soonest, capacity.nextFree(t));
      if (running.size > 0 && !blocked) soonest = Math.min(soonest, (Math.floor(t / 60) + 1) * 60);
    }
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
  const delta = logged.jobs === simulated.jobs ? change(simulated.total, logged.total) : "";
  return `${name} (${logged.jobs} jobs): logged ${s(logged)}; simulated ${s(simulated)}${delta}`;
}

/** The report as text, one fact per line. */
export function replayText(report: ReplayReport): string {
  const { parsed, assumptions } = report;
  const lines = [
    `Replayed ${parsed.jobs - parsed.slotless} queued jobs that ended ${report.from} to ${report.to}.`,
    `Parsed: ${parsed.jobs} jobs, ${parsed.exit75} exit 75, ${parsed.waited} s waited, ${parsed.ran} s ran, ${parsed.unparsed} unparsed lines.`,
    `Outside the queue: ${parsed.slotless} jobs. Unplaced in replay: ${report.unplaced.heavy} heavy, ${report.unplaced.light} light.`,
    laneLine("heavy", report.lanes.heavy),
    laneLine("light", report.lanes.light),
    `Slots held by something the log doesn't name (hours): ${Object.entries(assumptions.heldHours)
      .map(([slot, hours]) => `${slot} ${hours}`)
      .join(", ")}.`,
    ...assumptions.hosts.map(
      (h) => `${h.name}: ${h.slots} slots, ${h.speed} times this machine's speed with the copy.`,
    ),
    "Wait per day in seconds, logged / simulated:",
    ...report.days.map(
      (d) =>
        `${d.day} heavy ${d.logged.heavy} / ${d.simulated.heavy}, light ${d.logged.light} / ${d.simulated.light}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}
