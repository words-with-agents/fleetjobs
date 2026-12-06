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
  estimate?: number;
  max: number;
  remote: "auto" | "any" | "never";
  state: "queued" | "running" | "done";
  submittedAt: number;
  startedAt?: number;
  endedAt?: number;
  where?: string;
  slot?: string;
  exit?: number;
  owner: { pid: number; start: number };
  attempts: { where: string; exit: number; seconds: number; why?: string }[];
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

/** `bash` follows the rules the logs show; `default` picks the earliest finish. */
export type Policy = "bash" | "default";

/** A machine from the config file's `hosts`. */
export interface Host {
  name: string;
  /** The ssh destination, as `ssh` takes it. */
  address: string;
  slots: number;
  /** Speed relative to the local machine; 1 is as fast. */
  speed: number;
}

/** The copy of a working tree on a host. */
export interface Mirror {
  /** The path on the local machine; the host uses the same path. */
  cwd: string;
  /** The root commit of the repository, which keys the trust table. */
  rootCommit: string;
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
  ): Promise<{ started: boolean; exit: number }>;
  fetch(h: Host, m: Mirror): Promise<{ ok: boolean; files: number }>;
}

/** `trust.json` maps `${rootCommit} ${first three words}` to one of these. */
export interface TrustEntry {
  remotePass: number;
  remoteFail: number;
  disagreements: number;
  localOnlyUntil?: number;
}
