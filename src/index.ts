import type { Job } from "./schema.ts";

export interface SubmitOptions {
  cwd?: string;
  lane?: Job["lane"];
  remote?: Job["remote"];
}

/** Queues a command and returns the job id. */
export function submit(_argv: string[], _options?: SubmitOptions): Promise<string> {
  return Promise.reject(new Error("submit is not implemented"));
}

/** Resolves with the job's exit code once it is done. */
export function wait(_id: string): Promise<number> {
  return Promise.reject(new Error("wait is not implemented"));
}

/** The jobs the store knows, queued, running and recently done. */
export function status(): Promise<Job[]> {
  return Promise.reject(new Error("status is not implemented"));
}

/** Stops a job and frees its slot. */
export function cancel(_id: string): Promise<void> {
  return Promise.reject(new Error("cancel is not implemented"));
}
