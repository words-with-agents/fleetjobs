import {
  cancelJob,
  follow,
  listJobs,
  submitJob,
  type SubmitOptions,
  type WaitOptions,
} from "./jobs.ts";
import type { Job } from "./schema.ts";

export type { SubmitOptions, WaitOptions };

/**
 * Queues a command and returns the job id. While a job with the same working directory, argv
 * and variables is queued or running, returns that job's id instead of starting a second one.
 */
export async function submit(argv: string[], options?: SubmitOptions): Promise<string> {
  return (await submitJob(argv, options)).job.id;
}

/** Resolves with the job's exit code once it is done. */
export function wait(id: string, options: WaitOptions = {}): Promise<number> {
  return follow(id, options.output);
}

/** The jobs the store knows, queued, running and recently done. */
export function status(): Promise<Job[]> {
  return listJobs();
}

/** Stops a job and frees its slot. */
export async function cancel(id: string): Promise<void> {
  await cancelJob(id);
}
