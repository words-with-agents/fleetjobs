import type {
  Decision,
  Job,
  PlacementOption,
  PlacementReason,
  Policy,
  QueueState,
} from "./schema.ts";

/** Local slot names. heavy-3 opens only while Slimbook is idle, light-2 while the light lane has room. */
export const SLOTS = {
  heavy: ["heavy-1", "heavy-2"],
  idle: "heavy-3",
  light: "light-1",
  lightExtra: "light-2",
} as const;

/** Usage halves every 30 minutes, so a session that used little goes first. */
export const HALF_LIFE = 1800;
/** A job running this long counts as long, so one slot always keeps turning over. */
const LONG_AFTER = 1200;
const GB = 1024 * 1024;
/** What a job without history is assumed to take, in seconds. */
const UNKNOWN_ESTIMATE = 60;

const heavySlots = new Set<string>([...SLOTS.heavy, SLOTS.idle]);

/**
 * Decides what each queued job does next. Pure: the same state gives the same decisions.
 * Times in the state are epoch milliseconds; `usage` and estimates are seconds.
 */
export function schedule(state: QueueState, policy: Policy): Decision[] {
  return run(state, policy);
}

function run(state: QueueState, policy: Policy, trace?: PlacementReason[]): Decision[] {
  const free = freeLocalSlots(state);
  const order = (lane: Job["lane"]) =>
    state.queued
      .filter((job) => job.lane === lane)
      .map((job) => ({ job, score: score(job, state, policy) }))
      .sort((a, b) => a.score - b.score || a.job.submittedAt - b.job.submittedAt)
      .map(({ job }) => job);
  // Light goes first: a short heavy job borrows light-1 only while no light job waits.
  const light = order("light");
  const heavy = order("heavy");
  return policy === "bash"
    ? [...bashLight(state, light, free), ...bashHeavy(state, heavy, free, light.length > 0)]
    : [
        ...earliestLight(state, light, free, trace),
        ...earliestHeavy(state, heavy, free, light.length > 0, trace),
      ];
}

/** The default policy's decisions and the alternatives in the same job order. */
export function explainSchedule(state: QueueState): {
  decisions: Decision[];
  reasons: PlacementReason[];
} {
  const reasons: PlacementReason[] = [];
  return { decisions: run(state, "default", reasons), reasons };
}

function recordPlacement(
  trace: PlacementReason[],
  job: Job,
  state: QueueState,
  short: string | undefined,
): PlacementReason {
  const reason: PlacementReason = {
    id: job.id,
    estimate: job.estimate ?? UNKNOWN_ESTIMATE,
    estimateAssumed: job.estimate === undefined,
    options: [],
  };
  if (short !== undefined)
    reason.memory = { needKb: needGb(job.lane) * GB, availableKb: state.local.memAvailableKb };
  trace.push(reason);
  return reason;
}

function seconds(ms: number): number {
  return ms / 1000;
}

function freeLocalSlots(state: QueueState): Set<string> {
  const free = new Set<string>([...SLOTS.heavy, SLOTS.light]);
  if (state.local.idle) free.add(SLOTS.idle);
  if (state.local.lightRoom) free.add(SLOTS.lightExtra);
  for (const job of state.running) if (job.where === "local" && job.slot) free.delete(job.slot);
  return free;
}

/**
 * Lower goes first: the worktree's decayed slot-seconds, plus the seconds its jobs hold a heavy
 * slot now, minus the seconds this job has waited. Short jobs start 10 minutes ahead; under `bash`
 * long jobs start 30 minutes behind. A remote failure being confirmed goes before everything.
 */
function score(job: Job, state: QueueState, policy: Policy): number {
  let s = (state.usage[job.worktree] ?? 0) - seconds(state.now - job.submittedAt);
  for (const other of state.running)
    if (other.worktree === job.worktree && isLocalHeavy(other) && other.startedAt !== undefined)
      s += seconds(state.now - other.startedAt);
  if (job.class === "short") s -= 600;
  if (job.class === "long" && policy === "bash") s += 1800;
  if (job.class === "confirm") s = -1e12;
  return s;
}

function isLocalHeavy(job: Job): boolean {
  return job.where === "local" && job.slot !== undefined && heavySlots.has(job.slot);
}

const needGb = (lane: Job["lane"]) => (lane === "light" ? 2 : 4);

function memoryShort(state: QueueState, lane: Job["lane"]): string | undefined {
  return state.local.memAvailableKb < needGb(lane) * GB
    ? `less than ${needGb(lane)} GB of memory is free`
    : undefined;
}

function bashLight(state: QueueState, waiters: Job[], free: Set<string>): Decision[] {
  const decisions: Decision[] = [];
  const short = memoryShort(state, "light");
  let ahead = 0;
  for (const job of waiters) {
    const slot =
      short === undefined && ahead === 0
        ? [SLOTS.light, SLOTS.lightExtra].find((s) => free.has(s))
        : undefined;
    if (slot !== undefined) {
      free.delete(slot);
      decisions.push({ id: job.id, start: "local", slot });
      continue;
    }
    decisions.push({
      id: job.id,
      wait: short ?? (ahead > 0 ? `${ahead} job(s) go first` : "all light slots are busy"),
    });
    ahead++;
  }
  return decisions;
}

function offloadAfter(job: Job): number {
  if (job.class === "long" || (job.estimate !== undefined && job.estimate > 120)) return 0;
  return job.class === "short" ? 45 : 10;
}

function bashHeavy(
  state: QueueState,
  waiters: Job[],
  free: Set<string>,
  lightWaiting: boolean,
): Decision[] {
  const decisions: Decision[] = [];
  const short = memoryShort(state, "heavy");
  const hostUse = new Map(state.hosts.map((h) => [h.name, h.running]));
  let longHeld = state.running.some(
    (job) =>
      isLocalHeavy(job) &&
      (job.class === "long" ||
        (job.startedAt !== undefined && seconds(state.now - job.startedAt) >= LONG_AFTER)),
  );
  let ahead = 0;
  let aheadShort = 0;
  for (const job of waiters) {
    // Waiters that can't start now don't hold anyone back.
    if (job.class === "long" && longHeld) {
      decisions.push({
        id: job.id,
        wait: "another long job holds a slot, and long jobs run here one at a time",
      });
      continue;
    }
    let slot: string | undefined;
    if (short === undefined) {
      const tries: string[] = ahead === 0 ? [...SLOTS.heavy, SLOTS.idle] : [];
      if (job.class === "short" && aheadShort === 0 && !lightWaiting) tries.push(SLOTS.light);
      slot = tries.find((s) => free.has(s));
    }
    if (slot !== undefined) {
      free.delete(slot);
      if (job.class === "long") longHeld = true;
      decisions.push({ id: job.id, start: "local", slot });
      continue;
    }
    const host =
      job.remote !== "never" && seconds(state.now - job.submittedAt) >= offloadAfter(job)
        ? state.hosts.find((h) => h.busy === undefined && hostUse.get(h.name)! < h.slots)
        : undefined;
    if (host !== undefined) {
      hostUse.set(host.name, hostUse.get(host.name)! + 1);
      decisions.push({ id: job.id, start: host.name });
      continue;
    }
    decisions.push({
      id: job.id,
      wait: short ?? (ahead > 0 ? `${ahead} job(s) go first` : "all heavy slots are busy"),
    });
    ahead++;
    if (job.class === "short" || job.class === "confirm") aheadShort++;
  }
  return decisions;
}

/** A place a job can run and when it frees, in epoch milliseconds. */
type Place = Omit<PlacementOption, "finishAt">;

/** When a running job should end: its estimate, or as long again as it has run once past it. */
function expectedEnd(job: Job, now: number): number {
  const started = job.startedAt ?? now;
  const elapsed = now - started;
  const estimate = (job.estimate ?? UNKNOWN_ESTIMATE) * 1000;
  return now + (estimate > elapsed ? estimate - elapsed : elapsed / 2);
}

function localPlaces(state: QueueState, slots: readonly string[]): Place[] {
  return slots.map((slot) => {
    const holder = state.running.find((job) => job.where === "local" && job.slot === slot);
    return {
      where: "local",
      slot,
      freeAt: holder === undefined ? state.now : expectedEnd(holder, state.now),
      overhead: 0,
      speed: 1,
    };
  });
}

function hostPlaces(state: QueueState): Place[] {
  return state.hosts
    .filter((h) => h.busy === undefined)
    .flatMap((h) =>
      [
        ...Array.from({ length: Math.max(0, h.slots - h.running) }, () => state.now),
        // Slots held by jobs this state doesn't list have no known end, so only listed ones count.
        ...state.running
          .filter((job) => job.where === h.name)
          .map((job) => expectedEnd(job, state.now)),
      ].map((freeAt) => ({ where: h.name, freeAt, overhead: h.syncSeconds, speed: h.speed })),
    );
}

/**
 * Each waiter, in fair-share order, takes the place where it would finish first. When that place
 * is busy the job waits for it and holds it, so a later job can't take it first; a later job may
 * still start at once somewhere else. A place taken now leaves `lists`.
 */
function place(
  job: Job,
  places: Place[],
  lists: Place[][],
  now: number,
  reason?: PlacementReason,
): Decision {
  const estimate = job.estimate ?? UNKNOWN_ESTIMATE;
  let best: { place: Place; finishAt: number } | undefined;
  for (const p of places) {
    const finishAt = p.freeAt + (p.overhead + estimate / p.speed) * 1000;
    reason?.options.push({ ...p, finishAt });
    if (best === undefined || finishAt < best.finishAt) best = { place: p, finishAt };
  }
  // A stable sort keeps the order `best` breaks ties in, so the first option is the chosen one.
  reason?.options.sort((a, b) => a.finishAt - b.finishAt);
  // Every place went to jobs that start in this round.
  if (best === undefined) return { id: job.id, wait: "every slot just went to another job" };
  const { place: p, finishAt } = best;
  if (p.freeAt > now) {
    p.freeAt = finishAt;
    return { id: job.id, wait: `${p.slot ?? p.where} frees first` };
  }
  for (const list of lists) if (list.includes(p)) list.splice(list.indexOf(p), 1);
  return { id: job.id, start: p.where, ...(p.slot ? { slot: p.slot } : {}), finishAt };
}

function earliestLight(
  state: QueueState,
  waiters: Job[],
  free: Set<string>,
  trace?: PlacementReason[],
): Decision[] {
  const short = memoryShort(state, "light");
  const local = localPlaces(state, [
    SLOTS.light,
    ...(state.local.lightRoom ? [SLOTS.lightExtra] : []),
  ]);
  return waiters.map((job) => {
    const reason = trace && recordPlacement(trace, job, state, short);
    if (short !== undefined) return { id: job.id, wait: short };
    const decision = place(job, local, [local], state.now, reason);
    if ("slot" in decision && decision.slot !== undefined) free.delete(decision.slot);
    return decision;
  });
}

function earliestHeavy(
  state: QueueState,
  waiters: Job[],
  free: Set<string>,
  lightWaiting: boolean,
  trace?: PlacementReason[],
): Decision[] {
  const short = memoryShort(state, "heavy");
  const local = localPlaces(state, [...SLOTS.heavy, ...(state.local.idle ? [SLOTS.idle] : [])]);
  const remote = hostPlaces(state);
  // light-1 lends itself to short heavy jobs only while it is free and no light job waits.
  const borrow = !lightWaiting && free.has(SLOTS.light) ? localPlaces(state, [SLOTS.light]) : [];
  const lists = [local, remote, borrow];
  return waiters.map((job) => {
    const places = [
      ...(short === undefined ? local : []),
      ...(job.remote === "never" ? [] : remote),
      ...(short === undefined && job.class === "short" ? borrow : []),
    ];
    const reason = trace && recordPlacement(trace, job, state, short);
    return places.length === 0 && short !== undefined
      ? { id: job.id, wait: short }
      : place(job, places, lists, state.now, reason);
  });
}
