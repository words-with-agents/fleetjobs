// How the local machine reaches a host: `sshTransport()` over ssh and rsync, `localTransport(dir)`
// on this machine with `<dir>/<host name>` as the host's home, for tests. Both run src/host.ts
// on the host side, so a test exercises the same slots, install and copy-back code as a host.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { lstat, mkdir, open, readlink, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resultFilter } from "./report.ts";
import type { Host, Sinks, Transport } from "./schema.ts";

const PROBE_TIMEOUT_MS = 10_000;
/** After the caller lets go of a run, how long the host gets to stop the job and exit. */
const STOP_GRACE_MS = 40_000;

const SSH_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=4",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
];

// Whole-second comparisons miss same-size edits between runs, in either direction.
const RSYNC_COPY = ["-a", "--modify-window=-1", "--from0"];

const MAX_BYTES = 50 * 1024 * 1024;
/** Folders an install or a job makes again. */
const MADE_FOLDERS = [
  "node_modules",
  ".output",
  ".wrangler",
  ".data",
  "coverage",
  ".turbo",
  ".cache",
  ".vercel",
  ".netlify",
];
const LEFT_OUT_FILE = /\.(?:pem|log)$|^\.DS_Store$/;
export const SECRET = /^(\.env(?:\.|$)|\.dev\.vars)/;
export const NOT_SECRET = /\.(example|sample|template)$|^\.env\.dist$/;
const secret = (name: string): boolean => SECRET.test(name) && !NOT_SECRET.test(name);

/**
 * The includes that let tracked files through the filters below: a source folder can be called
 * coverage and a fixture sample.log, and the host's checkout must have what git has.
 */
function trackedIncludes(tracked: readonly string[]): string[] {
  const included = new Set<string>();
  for (const path of tracked) {
    const folders = path.split("/");
    const name = folders.pop()!;
    const first = folders.findIndex(
      (folder) =>
        MADE_FOLDERS.includes(folder) || LEFT_OUT_FILE.test(folder) || SECRET.test(folder),
    );
    if (first >= 0) {
      for (let i = first; i < folders.length; i++)
        included.add(`${folders.slice(0, i + 1).join("/")}/`);
    }
    if (first >= 0 || LEFT_OUT_FILE.test(name) || SECRET.test(name) || name === "node_modules")
      included.add(path);
  }
  return [...included].map((path) => `+ ${anchored(path)}`);
}

/**
 * rsync's rules, first match first. Left out of the mirror unless git tracks it: what an install
 * makes, git metadata, secrets, caches and build output the job makes again. `H` hides a name on
 * the sender only, so --delete removes it from a reused mirror; `-` also keeps what the host made.
 */
const rsyncRules = (tracked: readonly string[], ignored: readonly string[]): string[] => [
  ...trackedIncludes(tracked),
  // What the host installed beside a tracked file must stay.
  ...MADE_FOLDERS.map((name) => `- ${name}/**`),
  "- node_modules/",
  // A worktree may link its node_modules to another checkout's. Hidden on the sender only, so
  // --delete removes a link an earlier copy left where the host installs.
  "H node_modules",
  "- .git",
  "- /.fleetjobs-*",
  "- /.pnpm-store/",
  "H .env",
  "H .env.*",
  "H .dev.vars*",
  "H *.pem",
  // dist, .nuxt and .vitehub go along, because a typecheck or test may read them.
  "+ dist/",
  "+ .nuxt/",
  "+ .vitehub/",
  // Git decides what else is ignored. rsync's own ':- .gitignore' filter has no '!' negation, which
  // once left a tracked symlink dangling on the mirror.
  ...ignored.map((path) => `H ${anchored(path)}`),
  ...MADE_FOLDERS.map((name) => `- ${name}/`),
  "H *.log",
  "H .DS_Store",
];

// host.ts sits next to this module: host.ts beside the source, host.mjs in dist.
const here = fileURLToPath(import.meta.url);
const hostScript = join(dirname(here), `host${extname(here)}`);

interface Reach {
  /** Starts host.ts on the host with these arguments. */
  start(h: Host, args: string[]): ChildProcess;
  /**
   * The rsync spelling of the mirror of `root` on the host, made ready to receive and marked used,
   * so a host does not evict a mirror between its sync and its run.
   */
  mirror(h: Host, root: string): Promise<{ path: string; options: string[] }>;
  /** Whether host.ts runs jobs under bwrap at the checkout's own path. */
  wrap: boolean;
}

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** Runs jobs on hosts over ssh. Each call sends host.mjs whole, so hosts need only Node. */
export function sshTransport(): Transport {
  const code = readFileSync(hostScript, "utf8");
  const ssh = `ssh ${SSH_OPTIONS.join(" ")}`;
  return scriptTransport({
    start: (h, args) =>
      spawn(
        "ssh",
        [
          ...SSH_OPTIONS,
          h.address,
          // A non-login shell leaves Node and pnpm out of PATH on some hosts.
          `PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH" node --input-type=module -e ${quote(code)} host ${args.map(quote).join(" ")}`,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      ),
    mirror: async (h, root) => ({
      path: `${h.address}:overflow/mirror${root}/`,
      options: [
        "-z",
        "-e",
        ssh,
        `--rsync-path=mkdir -p ${quote(`overflow/mirror${root}`)} && touch ${quote(`overflow/mirror${root}/.fleetjobs-mirror-used`)} && rsync`,
      ],
    }),
    wrap: true,
  });
}

/**
 * Runs "hosts" on this machine: host `name` has its home at `<dir>/<name>`. Jobs run in the
 * mirror's own path, not under bwrap, which CI runners may not allow.
 */
export function localTransport(dir: string): Transport {
  return scriptTransport({
    start: (h, args) =>
      spawn(process.execPath, [hostScript, ...args], {
        env: { ...process.env, HOME: join(dir, h.name) },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    mirror: async (h, root) => {
      const path = join(dir, h.name, "overflow", `mirror${root}`);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, ".fleetjobs-mirror-used"), "");
      return { path: `${path}/`, options: [] };
    },
    wrap: false,
  });
}

function scriptTransport(reach: Reach): Transport {
  /** Runs host.ts to the end and returns its stdout. */
  const call = async (
    h: Host,
    args: string[],
    timeoutMs?: number,
    input?: string,
  ): Promise<string> => {
    const child = piped(reach.start(h, args));
    child.stdin!.end(input);
    const timer =
      timeoutMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const { code, stdout, stderr } = await collect(child);
    clearTimeout(timer);
    if (code !== 0) throw new Error(`${h.name}: host ${args[0]} exited ${code}: ${stderr.trim()}`);
    return stdout;
  };

  return {
    async probe(h) {
      const out = await call(h, ["probe", String(h.slots)], PROBE_TIMEOUT_MS);
      const answer = probeAnswer(JSON.parse(out.trim().split("\n").at(-1)!));
      if (answer === undefined) throw new Error(`${h.name}: the probe printed ${out.trim()}`);
      return answer;
    },

    async sync(h, m) {
      const ignored = await output("git", ["-C", m.root, ...ignoredArgs]);
      const tracked: string[] = [];
      const submodules = new Set<string>();
      // Git tracks a submodule's commit, but rsync would descend into its checkout.
      for (const entry of paths(await output("git", ["-C", m.root, "ls-files", "-z", "--stage"]))) {
        const path = entry.slice(entry.indexOf("\t") + 1);
        if (entry.startsWith("160000 ")) submodules.add(path);
        else if (!/^([.]fleetjobs-|[.]pnpm-store\/)/.test(path) && !path.split("/").some(secret))
          tracked.push(path);
      }
      const target = await reach.mirror(h, m.root);
      // Avoid inspecting files through a directory replaced by a link since git add.
      const directories = new Map<string, boolean>();
      const inside = (dir: string): boolean => {
        if (dir === ".") return true;
        if (!directories.has(dir))
          directories.set(
            dir,
            inside(dirname(dir)) &&
              lstatSync(join(m.root, dir), { throwIfNoEntry: false })?.isDirectory() === true,
          );
        return directories.get(dir)!;
      };
      const present: string[] = [];
      const large: string[] = [];
      const fixtures: string[] = [];
      for (const path of tracked) {
        if (!inside(dirname(path))) continue;
        const file = lstatSync(join(m.root, path), { throwIfNoEntry: false });
        if (file) present.push(path);
        if (file?.isFile() && file.size > MAX_BYTES) large.push(path);
        if (file && path.split("/").some((part) => MADE_FOLDERS.includes(part)))
          fixtures.push(path);
      }
      const list = [...new Set([...fixtures, ...large])].join("\0");
      await call(h, ["fixtures", m.root, String(Buffer.byteLength(list))], undefined, list);
      const copy = async (options: string[], list: string[]): Promise<number> => {
        const rsync = startRsync([
          ...RSYNC_COPY,
          ...options,
          ...target.options,
          `${m.root}/`,
          target.path,
        ]);
        rsync.stdin!.end(list.map((line) => `${line}\0`).join(""));
        const { code, stderr } = await collect(rsync);
        if (code === 0 || code === 24) return code;
        throw new Error(`rsync exited ${code}: ${stderr.trim().slice(0, 400)}`);
      };
      const all = ["--delete", `--max-size=${MAX_BYTES}`, "--filter=merge -"];
      const rules = [
        ...Array.from(submodules, (path) => `H ${anchored(path)}`),
        ...rsyncRules(present, excludedPaths(ignored)),
      ];
      // A vanished file can protect an old copy from --delete. Refresh the file list
      // once, so temporary files that keep disappearing cannot stall the job.
      if ((await copy(all, rules)) === 24) await copy(all, rules);
      // Traverse from the root so rsync never follows a parent link swapped in during sync.
      if (large.length > 0) {
        const includes = new Set<string>();
        for (const path of large) {
          for (let dir = dirname(path); dir !== "."; dir = dirname(dir))
            includes.add(`+ ${anchored(dir)}/`);
          includes.add(`+ ${anchored(path)}`);
        }
        await copy(["--filter=merge -"], [...includes, "- *"]);
      }
    },

    async run(h, m, argv, out: Sinks & { onClose?: () => void }, signal, env) {
      const id = randomUUID();
      const rel = relative(m.root, m.cwd) || ".";
      const args = [
        "run",
        String(h.slots),
        m.root,
        rel,
        m.lockHash,
        // Install commands are plain words, so spaces join them.
        (m.install ?? []).join(" "),
        reach.wrap ? "bwrap" : "none",
        id,
        "--",
        ...argv,
      ];
      const unreachable = (error: unknown): number => {
        out.stderr(
          Buffer.from(
            `fleetjobs: cannot start a job on ${h.name}: ${error instanceof Error ? error.message : String(error)}\n`,
          ),
        );
        return 255;
      };
      let child: ChildProcess;
      try {
        child = piped(reach.start(h, args));
      } catch (error) {
        // spawn throws when the command line is longer than the kernel takes.
        return { started: false, exit: unreachable(error) };
      }
      // The first line on stdin, so values never show on the ssh command line that `ps` lists.
      child.stdin!.write(`${JSON.stringify(env ?? {})}\n`);
      child.stdout!.on("data", (chunk: Buffer) => out.stdout(chunk));
      const stderr = resultFilter(id, out.stderr);
      child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk));
      // stdin stays open while this run wants the job; closing it tells the host to stop it.
      const stop = (): void => {
        child.stdin!.end();
        setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS).unref();
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      const code = await new Promise<number>((resolve) =>
        child
          .on("error", (error) => resolve(unreachable(error)))
          .on("close", (status, sig) => resolve(status ?? (sig === "SIGKILL" ? 137 : 143))),
      );
      signal.removeEventListener("abort", stop);
      out.onClose?.();
      // The exit code alone proves nothing: a host without Node, a full disk, a killed ssh or
      // host.ts itself also end with one. Only the host's own report is the job's result.
      const reported = stderr.end();
      if (reported !== undefined) return { started: true, exit: reported };
      // The connection can drop after the job finished. A reused mirror can still hold the
      // previous job's result if this one never started. Host.ts refused the job with 200 to 205.
      if (!signal.aborted && !(code >= 200 && code <= 205)) {
        const result = await call(h, ["result", m.root], PROBE_TIMEOUT_MS).catch(() => "");
        const [status, run] = result.split(" ");
        if (run === id && /^\d+$/.test(status!)) return { started: true, exit: Number(status) };
      }
      return { started: false, exit: code };
    },

    async fetch(h, m, retry) {
      const list = (await call(h, ["changed", m.root]))
        .split("\0")
        .filter((line) => line !== "")
        .map((line) => ({ sum: line.slice(0, 64), path: line.slice(66) }));
      if (list.length === 0) return { ok: true, files: 0 };
      const source = await reach.mirror(h, m.root);
      const rsync = startRsync([
        ...RSYNC_COPY,
        ...(retry ? ["--checksum"] : []),
        "--files-from=-",
        ...source.options,
        source.path,
        `${m.root}/`,
      ]);
      // rsync treats a leading # or ; as a comment even with --from0.
      rsync.stdin!.end(list.map(({ path }) => `./${path}\0`).join(""));
      const { code, stderr } = await collect(rsync);
      const files = list.length;
      if (code !== 0)
        return { ok: false, files, why: `rsync exited ${code}: ${stderr.trim().slice(0, 400)}` };
      // Build output can exceed both the open-file limit and the supervisor's memory.
      const buffer = Buffer.alloc(256 * 1024);
      for (const { sum, path } of list) {
        // A missing or unreadable file counts as a failed copy.
        const actual = await checksum(join(m.root, path), buffer).catch(() => undefined);
        if (actual !== sum)
          return { ok: false, files, why: `${path} here is not the file the job wrote` };
      }
      return { ok: true, files };
    },
  };
}

/** The paths git printed with -z. */
const paths = (text: string): string[] => text.split("\0").filter((path) => path !== "");

export const ignoredArgs = ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"];

export function excludedPaths(ignored: string): string[] {
  return ignored
    .split("\0")
    .filter((path) => path !== "" && !/(^|\/)(dist|\.nuxt|\.vitehub)\/$/.test(path));
}

/** A path from the checkout's root as an rsync pattern that matches only that path. */
function anchored(path: string): string {
  // rsync reads backslashes literally unless the pattern contains a wildcard.
  return `/${/[[*?]/.test(path) ? path.replace(/[[*?\\]/g, "\\$&") : path}`;
}

/** The sum host.ts printed for this path: of a file's bytes, or of a symlink's target. */
async function checksum(path: string, buffer: Buffer): Promise<string> {
  const hash = createHash("sha256");
  if ((await lstat(path)).isSymbolicLink()) return hash.update(await readlink(path)).digest("hex");
  const file = await open(path);
  try {
    for (;;) {
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === 0) return hash.digest("hex");
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

/** A host's probe answer, or undefined when the value has another shape. */
export function probeAnswer(value: unknown): { free: number; busy?: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const free: unknown = Reflect.get(value, "free");
  const busy: unknown = Reflect.get(value, "busy");
  if (typeof free !== "number") return undefined;
  return { free, ...(typeof busy === "string" ? { busy } : {}) };
}

/**
 * A child whose stdin may close before it read everything, as when a connection drops. Its exit
 * says what went wrong; without a listener the write error would end the supervisor.
 */
function piped(child: ChildProcess): ChildProcess {
  if (!child.stdin || !child.stdout || !child.stderr) {
    // When descriptors run out, Node returns no pipes and emits the spawn error next tick.
    child.once("error", () => {});
    throw new Error("Cannot open child process pipes.");
  }
  child.stdin.on("error", () => {});
  return child;
}

const startRsync = (args: string[]): ChildProcess =>
  piped(spawn("rsync", args, { stdio: ["pipe", "pipe", "pipe"] }));

function collect(child: ChildProcess): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  return new Promise((resolve) => {
    child.on("error", (error) => resolve({ code: 127, stdout, stderr: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 137, stdout, stderr }));
  });
}

async function output(command: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(command, args, {
    encoding: "buffer",
    maxBuffer: Infinity,
  });
  // A replacement character in an rsync exclusion would send the ignored file.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
}
