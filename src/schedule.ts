import type { Decision, Policy, QueueState } from "./schema.ts";

/**
 * Decides what each queued job does next. Pure: the same state gives the same decisions.
 * Both policies are first in, first out for now: the oldest job starts locally when Slimbook is idle.
 */
export function schedule(state: QueueState, policy: Policy): Decision[] {
  policy;
  const queued = [...state.queued].sort((a, b) => a.submittedAt - b.submittedAt);
  return queued.map((job, index) =>
    index === 0 && state.local.idle
      ? { id: job.id, start: "local" }
      : { id: job.id, wait: index === 0 ? "local is busy" : "behind an older job" },
  );
}
