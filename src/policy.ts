import type { Decision, Job, PlacementOption, PlacementReason, QueueState } from "./schema.ts";

/** Local slot names. heavy-3 opens only while Slimbook is idle, light-2 while the light lane has room. */
export const SLOTS = {
  heavy: ["heavy-1", "heavy-2"],
  idle: "heavy-3",
  light: "light-1",
  lightExtra: "light-2",
} as const;

export const HEAVY_DEFAULT_SECONDS = 1200;

export function queueLane(requested: Job["lane"], max: number): Job["lane"] {
  return requested === "light" && max > 0 && max <= HEAVY_DEFAULT_SECONDS ? "light" : "heavy";
}

function canBorrow(job: Job): boolean {
  return job.class === "short" && queueLane("light", job.max) === "light";
}

/** Usage halves every 30 minutes, so a session that used little goes first. */
export const HALF_LIFE = 1800;
/** The seconds a remote failure being confirmed starts ahead of the other jobs. */
const CONFIRM_AHEAD = 1800;
const GB = 1024 * 1024;
/** What a job without history is assumed to take, in seconds. */
const UNKNOWN_ESTIMATE = 60;

const heavySlots = new Set<string>([...SLOTS.heavy, SLOTS.idle]);

/**
 * Decides what each queued job does next. Pure: the same state gives the same decisions.
 * Times in the state are epoch milliseconds; `usage` and estimates are seconds.
 */
export function schedule(state: QueueState): Decision[] {
  return run(state);
}

/**
 * Returns only the `start` decisions `schedule(state)` would make, skipping `wait` decisions
 * once no immediately free place remains. Used by `replay()`, which ignores wait decisions.
 */
export function scheduleStarts(state: QueueState): Decision[] {
  return run(state, undefined, true);
}

function selectTopByScore(
  items: Job[],
  count: number,
  state: QueueState,
  runningHeavy: ReadonlyMap<string, number[]>,
  filter?: (job: Job) => boolean,
): Job[] {
  const bestJobs: Job[] = [];
  const bestScores: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const job = items[i]!;
    if (filter && !filter(job)) continue;
    const s = score(job, state, runningHeavy);
    let pos = bestJobs.length;
    if (pos === count) {
      const lastScore = bestScores[pos - 1]!;
      if (s > lastScore || (s === lastScore && job.submittedAt >= bestJobs[pos - 1]!.submittedAt))
        continue;
      pos--;
    } else {
      bestJobs.push(job);
      bestScores.push(s);
    }
    while (pos > 0) {
      const prevScore = bestScores[pos - 1]!;
      if (s > prevScore || (s === prevScore && job.submittedAt >= bestJobs[pos - 1]!.submittedAt))
        break;
      bestJobs[pos] = bestJobs[pos - 1]!;
      bestScores[pos] = prevScore;
      pos--;
    }
    bestJobs[pos] = job;
    bestScores[pos] = s;
  }
  return bestJobs;
}

export function scheduleWithBorrow(state: QueueState, canBorrow: boolean): Decision[] {
  return run(state, undefined, false, canBorrow);
}

function run(
  state: QueueState,
  trace?: PlacementReason[],
  startsOnly = false,
  canBorrow = true,
): Decision[] {
  const lightRaw: Job[] = [];
  const heavyRaw: Job[] = [];
  for (const job of state.queued) {
    if (job.lane === "light") lightRaw.push(job);
    else heavyRaw.push(job);
  }
  if (lightRaw.length === 0 && heavyRaw.length === 0) return [];
  const free = freeLocalSlots(state);
  let runningHeavy: Map<string, number[]> | undefined;
  if (lightRaw.length > 1 || heavyRaw.length > 1) {
    runningHeavy = new Map<string, number[]>();
    for (const other of state.running) {
      if (isLocalHeavy(other) && other.startedAt !== undefined) {
        const duration = seconds(state.now - other.startedAt);
        const durations = runningHeavy.get(other.worktree);
        if (durations) durations.push(duration);
        else runningHeavy.set(other.worktree, [duration]);
      }
    }
  }
  const order = (items: Job[]) =>
    items.length <= 1
      ? items
      : items
          .map((job) => ({ job, score: score(job, state, runningHeavy!) }))
          .sort((a, b) => a.score - b.score || a.job.submittedAt - b.job.submittedAt)
          .map(({ job }) => job);
  // A queued heavy job that can use a host gets first choice of all hosts.
  const overflow =
    lightRaw.length > 0 && state.hosts.length > 0 && !heavyRaw.some((job) => job.remote !== "never")
      ? hostPlaces(state, "light")
      : [];
  // Light goes first: a short heavy job borrows light-1 only while no light job waits.
  const lightDecisions =
    lightRaw.length > 0
      ? earliestLight(
          state,
          startsOnly && overflow.length === 0 ? lightRaw : order(lightRaw),
          free,
          overflow,
          trace,
          startsOnly,
          runningHeavy,
        )
      : [];
  if (heavyRaw.length === 0) return lightDecisions;
  const heavyDecisions = earliestHeavy(
    state,
    startsOnly && state.hosts.length === 0 ? heavyRaw : order(heavyRaw),
    free,
    !canBorrow || lightRaw.length > 0,
    trace,
    startsOnly,
    runningHeavy,
  );
  return lightDecisions.length === 0 ? heavyDecisions : [...lightDecisions, ...heavyDecisions];
}

/** The scheduler's decisions and the alternatives in the same job order. */
export function explainSchedule(state: QueueState): {
  decisions: Decision[];
  reasons: PlacementReason[];
} {
  const reasons: PlacementReason[] = [];
  return { decisions: run(state, reasons), reasons };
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
 * slot now, minus the seconds this job has waited. Short jobs start 10 minutes ahead. A remote
 * failure being confirmed starts 30 minutes ahead whatever its worktree used: its caller already
 * waited for the host, but one confirmation after another must not hold a job here for hours.
 */
function score(job: Job, state: QueueState, runningHeavy: ReadonlyMap<string, number[]>): number {
  // Preserve addition order so fractional ties still go to the older job.
  let s = (state.usage[job.worktree] ?? 0) - seconds(state.now - job.submittedAt);
  const durations = runningHeavy.get(job.worktree);
  if (durations) for (const duration of durations) s += duration;
  if (job.class === "short") s -= 600;
  if (job.class === "confirm") s = -seconds(state.now - job.submittedAt) - CONFIRM_AHEAD;
  return s;
}

function isLocalHeavy(job: Job): boolean {
  return job.where === "local" && job.slot !== undefined && heavySlots.has(job.slot);
}

/** The GB of free memory a job of this lane needs to start. */
export const needGb = (lane: Job["lane"]): number => (lane === "light" ? 2 : 4);

function memoryShort(state: QueueState, lane: Job["lane"]): string | undefined {
  return state.local.memAvailableKb < needGb(lane) * GB
    ? `less than ${needGb(lane)} GB of memory is free`
    : undefined;
}

/** A place a job can run and when it frees, in epoch milliseconds, with the job that runs there now. */
type Place = Omit<PlacementOption, "finishAt"> & { holder?: Job; mirrors?: Set<string> };

/**
 * Who holds a busy slot and for how long, for the line a waiting job prints. The id is enough to
 * find the command in `fj status`: its arguments may hold a secret, so they stay out of this line.
 */
function heldBy(holder: Job, now: number): string {
  const ms = now - (holder.startedAt ?? now);
  const time = ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`;
  return ` (job ${holder.id} has held it for ${time})`;
}

/** When a running job should end: its estimate, or as long again as it has run once past it. */
export function expectedEnd(job: Job, now: number): number {
  const started = job.startedAt ?? now;
  const elapsed = now - started;
  const estimate = (job.estimate ?? UNKNOWN_ESTIMATE) * 1000;
  return now + (estimate > elapsed ? estimate - elapsed : elapsed / 2);
}

function localPlaces(state: QueueState, slots: readonly string[]): Place[] {
  const places: Place[] = [];
  const running = state.running;
  for (const slot of slots) {
    let holder: Job | undefined;
    for (let i = 0; i < running.length; i++) {
      const job = running[i]!;
      if (job.where === "local" && job.slot === slot) {
        holder = job;
        break;
      }
    }
    places.push({
      where: "local",
      slot,
      freeAt: holder === undefined ? state.now : expectedEnd(holder, state.now),
      overhead: 0,
      speed: 1,
      ...(holder === undefined ? {} : { holder }),
    });
  }
  return places;
}

/** The supervisor connects to the first configured host with the chosen name. */
export function uniqueHosts<T extends { name: string }>(hosts: T[]): T[] {
  if (hosts.length < 2) return hosts;
  const seen = new Set<string>();
  return hosts.filter(({ name }) => {
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

function hostPlaces(state: QueueState, lane: Job["lane"]): Place[] {
  const places: Place[] = [];
  const running = state.running;
  for (const h of uniqueHosts(state.hosts)) {
    if (h.busy !== undefined || (lane === "light" && h.running > 0)) continue;
    const mirrors = new Set(
      running.filter((job) => job.where === h.name).map((job) => job.worktree),
    );
    const slots = lane === "light" ? Math.min(h.slots, 1) : h.slots;
    const freeCount = Math.floor(slots - h.running);
    for (let i = 0; i < freeCount; i++) {
      places.push({
        mirrors,
        where: h.name,
        freeAt: state.now,
        overhead: h.syncSeconds,
        speed: h.speed,
      });
    }
    if (lane === "light") continue;
    // Slots held by jobs this state doesn't list have no known end, so only listed ones count.
    for (let i = 0; i < running.length; i++) {
      const job = running[i]!;
      if (job.where === h.name) {
        places.push({
          mirrors,
          where: h.name,
          freeAt: expectedEnd(job, state.now),
          overhead: h.syncSeconds,
          speed: h.speed,
        });
      }
    }
  }
  return places;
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
    if (p.mirrors?.has(job.worktree)) continue;
    const finishAt = p.freeAt + (p.overhead + estimate / p.speed) * 1000;
    if (reason !== undefined) {
      const { holder: _holder, mirrors: _mirrors, ...option } = p;
      reason.options.push({ ...option, finishAt });
    }
    if (best === undefined || finishAt < best.finishAt) best = { place: p, finishAt };
  }
  // A stable sort keeps the order `best` breaks ties in, so the first option is the chosen one.
  reason?.options.sort((a, b) => a.finishAt - b.finishAt);
  // Every place went to jobs that start in this round.
  if (best === undefined) return { id: job.id, wait: "every slot just went to another job" };
  const { place: p, finishAt } = best;
  if (p.freeAt > now) {
    p.freeAt = finishAt;
    return {
      id: job.id,
      wait: `${p.slot ?? p.where} frees first${p.holder === undefined ? "" : heldBy(p.holder, now)}`,
    };
  }
  p.mirrors?.add(job.worktree);
  for (const list of lists) {
    const idx = list.indexOf(p);
    if (idx !== -1) list.splice(idx, 1);
  }
  return { id: job.id, start: p.where, ...(p.slot ? { slot: p.slot } : {}), finishAt };
}

function earliestLight(
  state: QueueState,
  waiters: Job[],
  free: Set<string>,
  overflow: Place[],
  trace?: PlacementReason[],
  startsOnly = false,
  runningHeavy?: ReadonlyMap<string, number[]>,
): Decision[] {
  const short = memoryShort(state, "light");
  const local =
    short !== undefined
      ? []
      : localPlaces(state, [SLOTS.light, ...(state.local.lightRoom ? [SLOTS.lightExtra] : [])]);
  if (startsOnly && overflow.length === 0) {
    let freeNow = 0;
    for (const p of local) if (p.freeAt <= state.now) freeNow++;
    if (freeNow === 0) return [];
    const chosen =
      waiters.length <= 1 ? waiters : selectTopByScore(waiters, freeNow, state, runningHeavy!);
    const out: Decision[] = [];
    for (const job of chosen) {
      const decision = place(job, local, [local], state.now);
      if ("start" in decision) {
        if (decision.slot !== undefined) free.delete(decision.slot);
        out.push(decision);
        if (--freeNow === 0) break;
      }
    }
    return out;
  }
  const out: Decision[] = [];
  for (const job of waiters) {
    const reason = trace && recordPlacement(trace, job, state, short);
    const places =
      job.remote === "never" || overflow.length === 0 || local.some((p) => p.freeAt <= state.now)
        ? local
        : [...local, ...overflow];
    const decision =
      short !== undefined && places.length === 0
        ? { id: job.id, wait: short }
        : place(job, places, [local, overflow], state.now, reason);
    if ("slot" in decision && decision.slot !== undefined) free.delete(decision.slot);
    if (!startsOnly || "start" in decision) out.push(decision);
  }
  return out;
}

function earliestHeavy(
  state: QueueState,
  waiters: Job[],
  free: Set<string>,
  borrowClosed: boolean,
  trace?: PlacementReason[],
  startsOnly = false,
  runningHeavy?: ReadonlyMap<string, number[]>,
): Decision[] {
  const short = memoryShort(state, "heavy");
  const local = localPlaces(state, [...SLOTS.heavy, ...(state.local.idle ? [SLOTS.idle] : [])]);
  const remote = hostPlaces(state, "heavy");
  // light-1 lends itself to short heavy jobs only while it is free and no light job waits.
  const borrow = !borrowClosed && free.has(SLOTS.light) ? localPlaces(state, [SLOTS.light]) : [];
  const lists = [local, remote, borrow];
  const freeHeavy = local.filter((p) => p.freeAt <= state.now).length;
  const lendFirst =
    borrow.length > 0 && waiters.length > freeHeavy && waiters.some((job) => !canBorrow(job));
  function choices(job: Job): Place[] {
    const here = short === undefined ? local : [];
    const away = job.remote === "never" ? [] : remote;
    if (short === undefined && canBorrow(job) && borrow.length > 0)
      return lendFirst ? [...borrow, ...here, ...away] : [...here, ...away, ...borrow];
    return away.length === 0 ? here : [...here, ...away];
  }
  if (startsOnly) {
    let localFree = short === undefined ? freeHeavy : 0;
    let remoteFree = 0;
    for (const p of remote) if (p.freeAt <= state.now) remoteFree++;
    let borrowFree = short === undefined ? borrow.length : 0;
    if (localFree === 0 && remoteFree === 0 && borrowFree === 0) return [];
    // With no remote hosts, local slots share overhead=0 and speed=1, so free local slots always
    // beat busy ones and only the top-scoring waiters matching available free slots can start.
    if (state.hosts.length === 0 && short === undefined) {
      const out: Decision[] = [];
      let started: Set<string> | undefined;
      if (localFree > 0) {
        const top =
          waiters.length <= 1
            ? waiters
            : selectTopByScore(waiters, localFree + Number(lendFirst), state, runningHeavy!);
        for (const job of top) {
          const places = choices(job);
          const decision = place(job, places, lists, state.now);
          if ("start" in decision) {
            out.push(decision);
            if (borrow.length > 0) (started ??= new Set()).add(job.id);
          }
        }
      }
      if (borrow.length > 0) {
        const pick =
          waiters.length <= 1
            ? waiters.filter((j) => canBorrow(j) && !started?.has(j.id))
            : selectTopByScore(
                waiters,
                1,
                state,
                runningHeavy!,
                (j) => canBorrow(j) && !started?.has(j.id),
              );
        for (const job of pick) {
          const decision = place(job, choices(job), lists, state.now);
          if ("start" in decision) out.push(decision);
        }
      }
      return out;
    }
    const out: Decision[] = [];
    for (const job of waiters) {
      const places = choices(job);
      if (places.length === 0 && short !== undefined) continue;
      const decision = place(job, places, lists, state.now);
      if ("start" in decision) {
        out.push(decision);
        if (decision.start !== "local") remoteFree--;
        else if (decision.slot === SLOTS.light) borrowFree--;
        else localFree--;
        if (localFree <= 0 && remoteFree <= 0 && borrowFree <= 0) break;
      }
    }
    return out;
  }
  return waiters.map((job) => {
    const places = choices(job);
    const reason = trace && recordPlacement(trace, job, state, short);
    return places.length === 0 && short !== undefined
      ? { id: job.id, wait: short }
      : place(job, places, lists, state.now, reason);
  });
}
