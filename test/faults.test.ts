// Fails each call the supervisor makes on the store, twice in a row, and checks that the job still
// runs once and leaves its own exit, with its output on a full disk. A new read or write that can
// end a job fails here.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { testJob } from "./job.ts";
import { JOB_SCHEMA, type Job } from "../src/schema.ts";
import { parseJob } from "../src/store.ts";

vi.setConfig({ testTimeout: 60_000 });
const supervisor = fileURLToPath(new URL("../src/supervisor.ts", import.meta.url));
let root: string;
let hook: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fleetjobs-faults-"));
  hook = join(root, "hook.mjs");
  await writeFile(
    hook,
    `import fs from "node:fs/promises";
     import { appendFileSync } from "node:fs";
     import { syncBuiltinESMExports } from "node:module";
     import { dirname } from "node:path";
     const { FAULT, FAULT_END, FAULT_LOG, FAULT_SKIP, FLEETJOBS_DIR } = process.env;
     // A random spot check would deliberately run the command twice.
     Math.random = () => 0.5;
     let seen = 0;
     // Every refusal takes 100 seconds, so that a test sees the end of a five-minute wait.
     let late = 0;
     const clock = Date.now;
     Date.now = () => clock() + late;
     if (process.argv[1]?.includes("supervisor"))
       for (const op of ["appendFile", "link", "mkdir", "open", "readdir", "readFile", "rename", "rm", "stat", "unlink", "writeFile"]) {
         const real = fs[op];
         fs[op] = async (path, ...rest) => {
           const place = String(path).replace(dirname(FLEETJOBS_DIR), "").replace(/\\d+[.-][0-9a-f.]+|\\.\\d+$/g, "*");
           const call = op + " " + place;
           // The command's own files are not the store's.
           if (place.startsWith("/repo")) return real(path, ...rest);
           if (FAULT_LOG) appendFileSync(FAULT_LOG, call + "\\n");
           if (call === FAULT && [0, 1].includes(seen++ - FAULT_SKIP)) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
           if (FAULT_END && op === "writeFile" && String(rest[0]).includes('"state":"done"')) {
             late += 100_000;
             throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
           }
           return real(path, ...rest);
         };
       }
     syncBuiltinESMExports();`,
  );
});
afterAll(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

let count = 0;
/** One supervisor with a store of its own; `fault` names the call that fails. */
async function supervise(where: "local" | "h1", env: Record<string, string>) {
  const dir = join(root, String(count++));
  const store = join(dir, "store");
  const repo = join(dir, "repo");
  const jobs = join(store, "jobs");
  for (const path of ["keys", "log", "hosts", "jobs/one", "jobs/cut"])
    await mkdir(join(store, path), { recursive: true });
  await mkdir(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  await mkdir(join(dir, "h1", "overflow"), { recursive: true });
  await writeFile(join(dir, "h1", "overflow", "ENABLED"), "");
  // Files cut short by a power loss must not stop the job.
  for (const file of ["jobs/cut/job.json", "hosts/h1.json", "hosts/h1.sync", "log/jobs.jsonl"])
    await writeFile(join(store, file), "{");
  await writeFile(join(store, "keys", "cut"), "cut");
  await writeFile(join(store, "keys", "one"), "one");
  const h1 = { name: "h1", address: join(dir, "h1") };
  const far = where === "h1";
  // A config or trust table that cannot be read keeps the job here, so that one needs a slot here.
  const slots =
    far && !/\/(config|trust)\.json$/.test(env.FAULT ?? "")
      ? { heavy: 0, idle: 0, light: 0, lightExtra: 0 }
      : {};
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({ local: slots, hosts: far ? [h1] : [] }),
  );
  const spec: Omit<Job, "owner"> = {
    ...testJob(repo),
    schema: JOB_SCHEMA,
    id: "one",
    key: "one",
    argv: [
      "sh",
      "-c",
      `echo out; echo ran >> ${far ? "ran" : join(dir, "ran")}; exit ${far ? 0 : 4}`,
    ],
    remote: far ? "any" : "never",
    state: "queued",
    submittedAt: Date.now() / 1000,
  };
  const said = join(dir, "said");
  const output = openSync(env.FAULT_END === undefined ? "/dev/full" : said, "w");
  const child = spawn(process.execPath, ["--import", hook, supervisor, JSON.stringify(spec)], {
    cwd: repo,
    env: {
      ...process.env,
      HOME: dir,
      FLEETJOBS_DIR: store,
      FLEETJOBS_CONFIG: join(dir, "config.json"),
      FLEETJOBS_NO_SCOPE: "1",
      FLEETJOBS_HOST_MIN_DISK_GB: "0",
      FLEETJOBS_HOST_MIN_MEM_GB: "0",
      FLEETJOBS_HOST_MAX_OTHERS: "101",
      FLEETJOBS_HOST_KEEP_FREE_GB: "0",
      ...env,
    },
    stdio: ["ignore", output, output, "pipe"],
  });
  closeSync(output);
  let ready = false;
  child.stdio[3]!.on("data", () => (ready = true));
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  const ran = join(far ? repo : dir, "ran");
  const text = await readFile(join(jobs, "one", "job.json"), "utf8").catch(() => undefined);
  const job = text === undefined ? undefined : parseJob(text);
  return {
    ready,
    state: job?.state,
    exit: job?.exit,
    ran: existsSync(ran) ? (await readFile(ran, "utf8")).split("\n").length - 1 : 0,
    locked: existsSync(join(store, "queue.lock")),
    said: env.FAULT_END === undefined ? undefined : await readFile(said, "utf8"),
  };
}

describe("a store call that fails", () => {
  // What failed for a local job already. A job for a host reads the config before it queues, and
  // writes its own record at other moments.
  const covered = new Set<string>();
  it.each(["local", "h1"] as const)("ends no job that runs on %s", async (where) => {
    const log = join(root, `${where}.log`);
    const good = {
      ready: true,
      state: "done",
      exit: where === "local" ? 4 : 0,
      ran: 1,
      locked: false,
    };
    expect(await supervise(where, { FAULT_LOG: log })).toEqual(good);
    const made = (await readFile(log, "utf8")).trimEnd().split("\n");
    // Each call fails the first two times, and a write also at its later turns, because the same
    // record is written before the job starts, while it runs and when it ends.
    const names = [...new Set(made)].filter(
      (c) => !covered.has(c) || /\/(config|job)\.json/.test(c),
    );
    for (const name of names) covered.add(name);
    const calls = names.flatMap((call) =>
      (/^(rename|writeFile) /.test(call) ? [0, 2, 4] : [0])
        .filter((skip) => skip < made.filter((c) => c === call).length)
        .map((skip) => ({ FAULT: call, FAULT_SKIP: String(skip) })),
    );
    expect(calls.length).toBeGreaterThan(10);
    const bad: unknown[] = [];
    const next = async (): Promise<void> => {
      for (let call = calls.pop(); call !== undefined; call = calls.pop()) {
        const result = await supervise(where, call);
        // The caller gets an error when the job could not be recorded at all.
        const recorded = result.ready || result.ran > 0 || result.state !== undefined;
        if (!recorded && call.FAULT.includes("/one/job.json")) continue;
        if (JSON.stringify(result) !== JSON.stringify(good)) bad.push({ ...call, ...result });
      }
    };
    await Promise.all(Array.from({ length: 6 }, next));
    expect(bad).toEqual([]);
  });
});

it("says that a result waits for the store, and why it was lost", async () => {
  const { said } = await supervise("local", { FAULT_END: "1" });
  expect(said!.split("\n").filter((line) => line.includes("EIO"))).toEqual([
    "fleetjobs: the command ended with exit 4, but its result cannot be saved yet (EIO: injected). Trying again for up to 5 minutes.",
    "fleetjobs: the result (exit 4) is lost, because it could not be saved: EIO: injected",
  ]);
});
