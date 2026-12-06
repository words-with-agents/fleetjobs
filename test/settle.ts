import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, parseJob } from "../src/store.ts";

/** Waits until every supervisor in `store` has exited: one still writes its log line and prunes after its job is done. */
export async function settle(store: string): Promise<void> {
  const ids = await readdir(join(store, "jobs")).catch(() => []);
  for (const id of ids) {
    const text = await readFile(join(store, "jobs", id, "job.json"), "utf8").catch(() => undefined);
    const job = text === undefined ? undefined : parseJob(text);
    while (job !== undefined && alive(job.owner)) await sleep(20);
  }
}
