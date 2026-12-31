// The shared types: the job record, what the scheduler reads and decides, and what a transport does.
// `fleetjobs/schema` exports only types and the schema id.

export const JOB_SCHEMA = "fleetjobs/job@1";

export interface Job {
  schema: typeof JOB_SCHEMA;
  id: string;
  key: string;
  cwd: string;
  argv: string[];
  lane: "heavy" | "light";
  class: "short" | "normal" | "long" | "confirm" | "sample";
  worktree: string;
  /** The git folder the worktrees of one repository share; absent outside git. */
  repo?: string;
  estimate?: number;
  max: number;
  remote: "auto" | "any" | "never";
  /** The variables the caller set beyond its session's own, which a run on a host gets too. */
  env?: Record<string, string>;
  /** The names of the variables the caller set that look like secrets; their values stay here. */
  secretEnv?: string[];
  /** Started by a blocking `fj <cmd>`, so it leaves the queue sooner when nobody waits. */
  blocking?: boolean;
  state: "queued" | "running" | "done";
  submittedAt: number;
  /**
   * When the job went back to the queue after a run on a host. Its place in the queue still
   * counts from `submittedAt`; this is only how long it has stood in the queue this time.
   */
  requeuedAt?: number;
  startedAt?: number;
  /** Start of the active command attempt, while its time budget is in use. */
  commandStartedAt?: number;
  endedAt?: number;
  where?: string;
  slot?: string;
  exit?: number;
  owner: { pid: number; start: number };
  /** The command's own process while it runs here. It goes on when its supervisor is killed. */
  command?: { pid: number; start: number; scope?: string };
  attempts: { where: string; exit: number; seconds: number; why?: string }[];
  /** The seconds this job stood in the queue, by what the scheduler or this machine said held it. */
  waits?: Record<string, number>;
}

/** Everything `schedule` reads; it touches no clock, disk or network. */
export interface QueueState {
  now: number;
  queued: Job[];
  running: Job[];
  usage: Record<string, number>;
  local: { memAvailableKb: number; idle: boolean; lightRoom: boolean };
  hosts: {
    name: string;
    slots: number;
    running: number;
    busy?: string;
    syncSeconds: number;
    speed: number;
  }[];
}

export type Decision =
  | { id: string; start: string; slot?: string; finishAt?: number }
  | { id: string; wait: string };

/** A place `schedule` weighed for a job, with the times in epoch milliseconds and the speed and copy seconds it used. */
export interface PlacementOption {
  where: string;
  slot?: string;
  /** When the place is free; `QueueState.now` or earlier means free now. */
  freeAt: number;
  /** Seconds added to every job there: the copy to a host. */
  overhead: number;
  speed: number;
  /** `freeAt` plus overhead plus the estimate divided by speed. */
  finishAt: number;
}

export interface PlacementReason {
  id: string;
  /** The seconds used, from the job's history or the assumed default. */
  estimate: number;
  estimateAssumed: boolean;
  /** Earliest finish first; the first one is where the job starts or waits. Empty when none was open. */
  options: PlacementOption[];
  /** Set when the local memory gate closed this machine's places. */
  memory?: { needKb: number; availableKb: number };
}

/** A machine from the config file's `hosts`. */
export interface Host {
  name: string;
  /** The ssh destination, as `ssh` takes it. */
  address: string;
  slots: number;
  /** Speed relative to the local machine; 1 is as fast. */
  speed: number;
}

/** The copy of a checkout on a host, at `~/overflow/mirror<root>` there. */
export interface Mirror {
  /** The checkout's top folder on the local machine; jobs on the host see their copy at this path. */
  root: string;
  /** The job's working directory, inside `root`. */
  cwd: string;
  /** The root commit of the repository, which keys the trust table. */
  rootCommit: string;
  /** A hash of the lockfiles and manifests: the host installs again when it changes. */
  lockHash: string;
  /** The install command, or undefined for a checkout without a lockfile. */
  install?: string[];
}

/** Where a running job's output goes. */
export interface Sinks {
  stdout: (chunk: Uint8Array) => void;
  stderr: (chunk: Uint8Array) => void;
}

export interface Transport {
  probe(h: Host): Promise<{ free: number; busy?: string }>;
  sync(h: Host, m: Mirror): Promise<void>;
  run(
    h: Host,
    m: Mirror,
    argv: string[],
    out: Sinks,
    signal: AbortSignal,
    /** The job's own variables, set over the host's environment. */
    env?: Record<string, string>,
  ): Promise<{ started: boolean; exit: number }>;
  /** `why` says what failed when `ok` is false. */
  fetch(h: Host, m: Mirror, retry?: boolean): Promise<{ ok: boolean; files: number; why?: string }>;
}

/** `trust.json` maps `${rootCommit} ${command}` (see `trustKey`) to one of these. */
export interface TrustEntry {
  remotePass: number;
  remoteFail: number;
  disagreements: number;
  /** Set after a pass on a host that failed here: every command of this entry stays here. */
  localOnlyUntil?: number;
  /** Commands that failed on a host and passed here, or that a host could not run, with the time each one stays here until. */
  localOnlyCommands?: Record<string, number>;
}
