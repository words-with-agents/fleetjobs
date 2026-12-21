import { JOB_SCHEMA, type Job } from "../src/schema.ts";

export function testJob(dir: string, result?: { endedAt: number; exit: number }): Job {
  return {
    schema: JOB_SCHEMA,
    id: "j1",
    key: "k1",
    cwd: dir,
    argv: ["true"],
    lane: "heavy",
    class: "normal",
    worktree: dir,
    max: 0,
    remote: "auto",
    state: result ? "done" : "queued",
    submittedAt: 0,
    ...result,
    owner: { pid: 1, start: 1 },
    attempts: [],
  };
}
