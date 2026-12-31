// Jobs on other machines: which jobs may leave this one, what the scheduler knows of each host,
// and one run on a host from copying the checkout to copying back what the job wrote.
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Host, Job, Mirror, QueueState, Sinks, Transport } from "./schema.ts";
import { allHosts } from "whohosts/adapters";
import { uniqueHosts } from "./policy.ts";
import { readConfig, writeAtomic } from "./store.ts";
import {
  excludedPaths,
  ignoredArgs,
  localTransport,
  probeAnswer,
  sshTransport,
} from "./transport.ts";

export interface RemoteConfig {
  hosts: Host[];
  /** `owner/repo` patterns, `*` for any part, whose jobs never leave this machine. */
  never: string[];
}

/** The `hosts` and `never` of the config file, read again on every tick. */
export async function readRemoteConfig(
  file: string,
  warn?: (message: string) => void,
): Promise<RemoteConfig> {
  const parsed = await readConfig(file, warn);
  const field = (from: unknown, name: string): unknown =>
    typeof from === "object" && from !== null ? Reflect.get(from, name) : undefined;
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const hosts: Host[] = [];
  for (const h of list(field(parsed, "hosts"))) {
    const [name, address, slots, speed] = ["name", "address", "slots", "speed"].map((key) =>
      field(h, key),
    );
    if (typeof name !== "string" || typeof address !== "string") {
      warn?.(`${file}: a host without a "name" and an "address" is left out.`);
      continue;
    }
    hosts.push({
      name,
      address,
      slots: typeof slots === "number" ? slots : 1,
      speed: typeof speed === "number" ? speed : 1,
    });
  }
  const never = field(parsed, "never");
  return {
    hosts: uniqueHosts(hosts),
    never: Array.isArray(never) ? never.filter((p) => typeof p === "string") : [],
  };
}

// --- which jobs may run elsewhere ---

/** Words that install, deploy, serve or drive a browser: such a job needs this machine. */
const LOCAL_WORDS =
  /^(install|i|add|remove|rm|update|up|upgrade|link|unlink|dlx|create|init|publish|deploy|release|changeset|dev|serve|preview|start|watch|--watch|-w|playwright|cypress|.*e2e.*|docker|docker-compose|wrangler|migrate|db:.*|prisma|drizzle-kit)$/;
/** Builds, tests, typechecks and lint read the checkout and report, so a mirror serves them. */
const REMOTE_WORDS =
  /^(tsc|vue-tsc|tsgo|typecheck|type-check|typecheck:.*|vitest|test|test:.*|lint|lint:.*|eslint|oxlint|biome|knip|vite-doctor|doctor|doctor:.*|build|build:.*|pack|generate|check|check:.*|--noEmit|.*#(build|test|typecheck|lint|check)|.*typecheck.*\.(mjs|js|ts))$/;
// The same flag can take a value in one command and stand alone in another.
const WRAPPER_OPTIONS = new Map([
  ["env", ["-C", "--chdir", "-u", "--unset"]],
  [
    "pnpm",
    [
      "-C",
      "--dir",
      "-F",
      "--filter",
      "--filter-prod",
      "--env-file",
      "--store-dir",
      "--state-dir",
      "--npmrc-auth-file",
      "--workspace-packages",
      "--registry",
      "--https-proxy",
      "--http-proxy",
      "--no-proxy",
      "--reporter",
      "--loglevel",
      "--test-pattern",
      "--changed-files-ignore-pattern",
      "--workspace-concurrency",
    ],
  ],
  ["git", ["-C"]],
  ["npm", ["-C", "--prefix"]],
  ["sudo", ["-u", "--user"]],
  ["runuser", ["-u", "--user"]],
  ["systemd-run", ["-u", "--unit"]],
]);
const VALUE_FLAGS = new Set(["-t", "--testNamePattern", "-g", "--grep", "-m", "--message"]);

/** Drop each test name or message before splitting its words could change placement. */
export function commandArgs(argv: readonly string[]): string[] {
  const args: string[] = [];
  let wrapper: string[] | undefined;
  let runner = false;
  let vpRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (wrapper?.includes(arg) && i + 1 < argv.length) {
      args.push(arg, argv[++i]!);
      continue;
    }
    // `vp run -t` takes no value: it also runs the tasks the named one depends on.
    if (VALUE_FLAGS.has(arg) && !(vpRun && !runner && arg === "-t")) {
      i++;
      continue;
    }
    const equals = arg.indexOf("=");
    if (equals >= 0 && VALUE_FLAGS.has(arg.slice(0, equals))) continue;
    if (!arg.startsWith("-") && !/^[^/]*=/.test(arg)) {
      // A shell owns even a flag-like $0. A test or commit can name a path like test/bash.
      const name = basename(arg);
      if (!runner && /^(?:ba|da|z|k)?sh$/.test(name)) return args.concat(argv.slice(i));
      vpRun ||= arg === "run" && basename(argv[i - 1] ?? "") === "vp";
      if (!/^(recursive|multi|m)$/.test(arg) || wrapper !== WRAPPER_OPTIONS.get("pnpm"))
        wrapper = WRAPPER_OPTIONS.get(name);
      runner ||=
        /^(?:test(?::.*)?|commit)$/.test(arg) || /^(?:vitest|jest|mocha)(?:\.[cm]?js)?$/.test(name);
    }
    args.push(arg);
  }
  return args;
}

/** A shell command such as `sh -c "vitest -t deploy"` can contain its own flags. */
export function words(argv: readonly string[]): string[] {
  return commandArgs(argv)
    .flatMap((arg) => commandArgs(arg.match(/(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g) ?? []))
    .flatMap((arg) => arg.split(/\s+/))
    .map((word) => word.slice(word.lastIndexOf("/") + 1));
}

function shellCommands(script: string): string[][] {
  const commands: string[][] = [[]];
  for (const token of script.match(/(?:[^\s'"\\;&|]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+|[;&|\n]+/g) ??
    []) {
    if (/^[;&|\n]/.test(token)) commands.push([]);
    else if (!/['"]/.test(token)) commands.at(-1)!.push(token.replace(/\\(\s)/g, "$1"));
    else commands.at(-1)!.push(token.replace(/^(['"])(.*)\1$/, "$2"));
  }
  return commands;
}

function scriptNames(
  args: readonly string[],
  commands: string[][],
  includeKnown = false,
): string[] | undefined {
  let i = 0;
  while (i < args.length) {
    if (args[i] === "exec" || args[i] === "command" || /^\w+=/.test(args[i]!)) i++;
    else if (basename(args[i]!) === "env") {
      i++;
      while (args[i]?.startsWith("-")) {
        const option = args[i++]!;
        if (/^(?:-C|--chdir(?:=|$))/.test(option)) return;
        if (WRAPPER_OPTIONS.get("env")?.includes(option)) i++;
        if (option === "--") break;
      }
    } else break;
  }
  if (basename(args[i] ?? "") === "corepack") i++;
  const manager = basename(args[i++] ?? "");
  if (/^(?:ba|da|z|k)?sh$/.test(manager) && /^-\w*c$/.test(args[i] ?? "")) {
    for (const command of shellCommands(args[i + 1] ?? "")) commands.push(command);
    return [];
  }
  if (/^(cd|pushd|popd)$/.test(manager)) return;
  if (!/^(pnpm|npm|yarn|bun)$/.test(manager)) return [];
  const selector =
    /^(?:--(?:prefix|dir|cwd|filter|filter-prod|workspace|workspaces|workspace-root|recursive)(?:=|$)|-[CFwrW])/;
  let run = false;
  while (i < args.length) {
    const arg = args[i]!;
    if (selector.test(arg)) return;
    if (arg.startsWith("-")) {
      if (WRAPPER_OPTIONS.get(manager)?.includes(arg)) i++;
    } else if (!run && (arg === "run" || arg === "run-script")) run = true;
    else break;
    i++;
  }
  let name = args[i];
  if (!run && /^(workspace|workspaces|recursive)$/.test(name ?? "")) return;
  if (manager === "npm") {
    // npm consumes its own options after the script name up to --.
    for (const arg of args.slice(i + 1)) {
      if (arg === "--") break;
      if (selector.test(arg)) return;
    }
    if (!run) {
      if (name === "t" || name === "tst") name = "test";
      else if (name !== "test" && name !== "start" && name !== "stop" && name !== "restart")
        return [];
    }
  }
  if (!name || (!includeKnown && (LOCAL_WORDS.test(name) || REMOTE_WORDS.test(name)))) return [];
  return manager === "npm" || manager === "pnpm" ? [name, "pre" + name, "post" + name] : [name];
}

// Follow script calls once each so cycles cannot stall the scheduler.
function packageScripts(argv: readonly string[], cwd: string, includeKnown = false) {
  const commands = [[...argv]];
  const names = new Set<string>();
  const commandsFound: string[][] = [];
  const result = { scripts: commandsFound, selectsPackage: false };
  for (const command of commands) {
    const calls = scriptNames(command, commands, includeKnown);
    if (!calls) result.selectsPackage = true;
    for (const name of calls ?? []) names.add(name);
  }
  for (const command of commands.slice(1)) result.scripts.push(command);
  if (!names.size) return result;
  let scripts: unknown;
  try {
    scripts = Reflect.get(JSON.parse(read(join(cwd, "package.json")) || "{}"), "scripts");
  } catch {
    // A package.json that does not parse names no script.
    return result;
  }
  if (typeof scripts !== "object" || scripts === null) return result;
  for (const name of names) {
    if (!Object.hasOwn(scripts, name)) continue;
    const script: unknown = Reflect.get(scripts, name);
    if (typeof script !== "string") continue;
    const nestedCommands = shellCommands(script);
    for (const command of nestedCommands) {
      result.scripts.push(command);
      const nested = scriptNames(command, nestedCommands, true);
      if (!nested) result.selectsPackage = true;
      for (const call of nested ?? []) names.add(call);
    }
  }
  return result;
}

/** A browser runner started by its path, such as `node node_modules/@playwright/test/cli.js`. */
const BROWSER_RUNNER = /node_modules\/@?(?:playwright|cypress)\//;

function offloadable(argv: readonly string[], scripts: string[][]): boolean {
  if ([...argv, ...scripts.flat()].some((arg) => BROWSER_RUNNER.test(arg))) return false;
  const list = [...words(argv), ...scripts.flatMap(words)];
  return !list.some((word) => LOCAL_WORDS.test(word)) && list.some((w) => REMOTE_WORDS.test(w));
}

function git(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  return args.includes("-z") ? result.stdout : result.stdout.trim();
}

/** `owner/repo` of the origin remote. */
function repoSlug(root: string): string | undefined {
  const url = git(root, ["remote", "get-url", "origin"]);
  return url === undefined ? undefined : /[:/]([^/:]+\/[^/]+?)(\.git)?$/.exec(url)?.[1];
}

const glob = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);

const SECRET = /^(\.env(?:\.|$)|\.dev\.vars)/;
const NOT_SECRET = /\.(example|sample|template)$|^\.env\.dist$/;

/**
 * The first file within four levels of `root` that holds secrets. A .pem in `fixtures`, the ones
 * git tracks, is a test fixture the repository already shares.
 */
function secretFile(root: Buffer, fixtures: ReadonlySet<string>, depth = 0): string | undefined {
  // A decoded name can point to a different directory or alias a tracked fixture.
  for (const entry of readdirSync(root, { withFileTypes: true, encoding: "buffer" })) {
    const name = entry.name.toString();
    if (name === "node_modules" || name === ".git") continue;
    const path = Buffer.concat([root, Buffer.from(sep), entry.name]);
    if (
      entry.isFile() &&
      !NOT_SECRET.test(name) &&
      (SECRET.test(name) ||
        (name.endsWith(".pem") && (!isUtf8(path) || !fixtures.has(path.toString()))))
    )
      return path.toString();
    if (entry.isDirectory() && depth < 3) {
      const found = secretFile(path, fixtures, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Names a login, a desktop, a terminal, systemd, a package manager or an agent session sets, or
 * fleetjobs' own settings. They describe this machine and session, not the job, so a host keeps its own.
 */
const SESSION_ENV = new RegExp(
  `^(HOME|USER|LOGNAME|PATH|SHELL|PWD|OLDPWD|SHLVL|_|HOSTNAME|HOSTTYPE|OSTYPE|MACHTYPE|MAIL|MOTD_SHOWN|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_.*|SSH_.*|XDG_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_.*|SESSION_MANAGER|DESKTOP_SESSION|GNOME_.*|GDM.*|KDE_.*|GTK_.*|QT_.*|GPG_.*|GIO_.*|TERM|TERM_.*|COLORTERM|COLUMNS|LINES|VTE_.*|KONSOLE_.*|TMUX.*|STY|WINDOW|LS_COLORS|LESS.*|PAGER|GIT_PAGER|EDITOR|VISUAL|GIT_EDITOR|HIST.*|PS[1-4]|PROMPT_COMMAND|INVOCATION_ID|JOURNAL_STREAM|MANAGERPID.*|SYSTEMD_.*|MEMORY_PRESSURE_.*|NOTIFY_SOCKET|LISTEN_.*|DOCKER_HOST|npm_.*|INIT_CWD|PNPM_HOME|NVM_.*|VOLTA_.*|FNM_.*|AI_AGENT|MCP_.*|VSCODE_.*|FLEETJOBS_(?:JOB_ID|CONFIG|DIR|MAX|LOCAL|REMOTE|SLICE|NO_SCOPE|OOM_WAIT|NIGHT_RUN|MAINTENANCE|ABANDON|HOST_[A-Z_]+))$|^(?:${allHosts.flatMap((host) => host.envPrefixes ?? []).join("|")})`,
);
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL|COOKIE|SESSION/i;

/**
 * What the caller set for this job: the variables outside the session's own, with their values,
 * and the names of the ones that look like secrets, whose values never leave this process.
 */
export function callerEnv(env: NodeJS.ProcessEnv): Pick<Job, "env" | "secretEnv"> {
  const set = Object.entries(env).filter(
    (pair): pair is [string, string] => !SESSION_ENV.test(pair[0]) && pair[1] !== undefined,
  );
  const secret = set.filter(([name]) => SECRET_ENV.test(name)).map(([name]) => name);
  const forwarded = set.filter(([name]) => !SECRET_ENV.test(name));
  return {
    ...(forwarded.length === 0 ? {} : { env: Object.fromEntries(forwarded) }),
    ...(secret.length === 0 ? {} : { secretEnv: secret }),
  };
}

/**
 * A loopback address with a port or after a URL scheme. A bare `localhost`, as in NO_PROXY, names
 * no service, and neither does the user name in `scheme://localhost:<password>@host`.
 */
const LOOPBACK_HOST = String.raw`(?:127\.0\.0\.1|localhost|\[::1\])`;
const LOOPBACK = new RegExp(
  String.raw`(?:(?:^|[^\w.-])(${LOOPBACK_HOST}:\d+)|://(?:[^/@\s]*@)?(${LOOPBACK_HOST}(?::\d+)?)(?![\w.-]))(?![^/?#\s]*@)`,
  "i",
);

const read = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json"];

/** The lockfiles and every source manifest; generated ones under dist change on every build. */
function lockHash(root: string): string {
  const hash = createHash("sha256");
  for (const name of [
    "pnpm-lock.yaml",
    "package-lock.json",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".pnpmfile.cjs",
  ])
    hash.update(read(join(root, name)));
  const manifests = git(root, [
    "ls-files",
    "-co",
    "--exclude-standard",
    "--",
    "*package.json",
    "patches/*",
  ]);
  for (const file of manifests?.split("\n") ?? [])
    if (file !== "") hash.update(read(join(root, file)));
  return hash.digest("hex").slice(0, 32);
}

/**
 * A file the command names that the copy leaves out because git ignores it. A test runner does not
 * complain about a missing one: it passes with the tests it did find.
 */
function withheldFile(root: string, cwd: string, args: string[]): string | null | undefined {
  const files = args
    // An argv entry can be a single path with spaces or a shell command.
    .flatMap((arg) => (/\s/.test(arg) ? [arg, ...arg.split(/\s+/)] : [arg]))
    .flatMap((word) => {
      const value = /^--?[^=\s]+=(.+)$/s.exec(word)?.[1];
      return value ? [word, value.replace(/^(['"])(.*)\1$/, "$2")] : [word];
    })
    .map((word) => relative(root, resolve(cwd, word)))
    .flatMap((path) => {
      if (path === ".." || path.startsWith("../") || /(^|\/)node_modules\//.test(path)) return [];
      try {
        const file = join(root, path);
        if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return [];
        const target = relative(root, realpathSync.native(file));
        return target === path ? [path] : [path, target];
      } catch {
        // An argument such as inline code can exceed the filesystem's name limit.
        return [];
      }
    });
  if (files.some((path) => path === ".." || path.startsWith("../"))) return "..";
  if (files.length === 0) return undefined;
  // Git can exclude a whole parent before rsync reaches a nested dist directory.
  const ignored = git(root, ignoredArgs);
  // A large exclusion list can exceed spawnSync's output limit.
  if (ignored === undefined) return null;
  const excluded = new Set(excludedPaths(ignored));
  return files.find((path) => {
    if (excluded.has(path)) return true;
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir))
      if (excluded.has(dir + "/")) return true;
    return false;
  });
}

/**
 * The mirror a job would run in, or why it stays here. `remote: "any"` (FLEETJOBS_REMOTE=1) lets any
 * command go; `auto` only builds, tests, typechecks and lint in a checkout with a lockfile.
 */
export function eligibility(
  job: Pick<Job, "argv" | "cwd" | "env" | "remote" | "secretEnv">,
  config: RemoteConfig,
): Mirror | { local: string } {
  if (job.remote === "never") return { local: "FLEETJOBS_LOCAL=1 keeps it here" };
  if (config.hosts.length === 0) return { local: "the config lists no hosts" };
  const { scripts } = packageScripts(job.argv, job.cwd);
  const expanded = packageScripts(job.argv, job.cwd, true);
  if (expanded.selectsPackage && job.remote === "auto")
    return { local: "the command selects another package" };
  if (job.remote === "auto" && !offloadable(job.argv, scripts))
    return { local: "only builds, tests, typechecks and lint run elsewhere" };
  const rawRoot = git(job.cwd, ["rev-parse", "--show-toplevel"]);
  if (rawRoot === undefined) return { local: "it is not in a git checkout" };
  let root: string;
  let cwd: string;
  try {
    root = realpathSync(rawRoot);
    cwd = realpathSync(job.cwd);
  } catch {
    // Mixing a symlink path with a physical path can point outside the mirror.
    return { local: "the checkout or working directory could not be resolved" };
  }
  const rel = relative(root, cwd);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
    return { local: "the working directory is outside the checkout" };
  // The host installs from the root's lockfile only. In a folder with its own, pnpm would install
  // during the job, into a store it makes inside the mirror.
  if (job.remote === "auto")
    for (let dir = cwd; dir !== root; dir = dirname(dir))
      if (LOCKFILES.some((name) => existsSync(join(dir, name))))
        return { local: `${relative(root, dir)} installs from its own lockfile` };
  const slug = repoSlug(root);
  const never = config.never.find((pattern) => slug !== undefined && glob(pattern).test(slug));
  if (never !== undefined) return { local: `the config keeps ${never} here` };
  // Paths outside the checkout don't exist on the host.
  const home = homedir();
  const args = [...job.argv, ...scripts.flat()];
  if (args.some((arg) => (arg.includes(home) && !arg.includes(root)) || arg.includes("/tmp/")))
    return { local: "it names files outside the checkout" };
  // A name like npm test determines placement but its script can still name ignored inputs.
  const absent = withheldFile(root, cwd, [...job.argv, ...expanded.scripts.flat()]);
  if (absent === "..") return { local: "it names files outside the checkout" };
  if (absent === null) return { local: "git could not list ignored files" };
  if (absent !== undefined) return { local: `it names ${absent}, which git ignores` };
  // A database or server the caller started listens on this machine only.
  const service = [...args, ...Object.values(job.env ?? {})]
    .map((word) => LOOPBACK.exec(word))
    .map((found) => found?.[1] ?? found?.[2])
    .find((found) => found !== undefined);
  if (service !== undefined) return { local: `it names a service on this machine (${service})` };
  // Secrets stay here, and a job that needs them would fail on the mirror.
  if (job.secretEnv !== undefined)
    return { local: `it sets variables that look like secrets: ${job.secretEnv.join(", ")}` };
  const pems = git(root, ["ls-files", "-z", "--", "*.pem"])?.split("\0") ?? [];
  const secret = secretFile(Buffer.from(root), new Set(pems.map((path) => join(root, path))));
  if (secret !== undefined) return { local: `${secret} holds secrets` };
  if (read(join(root, ".npmrc")).includes("_auth")) return { local: ".npmrc holds a token" };
  const install = existsSync(join(root, "pnpm-lock.yaml"))
    ? ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]
    : existsSync(join(root, "package-lock.json"))
      ? ["npm", "ci", "--no-audit", "--no-fund"]
      : undefined;
  if (install === undefined && job.remote === "auto")
    return { local: "the checkout has no lockfile to install from" };
  return {
    root,
    cwd,
    rootCommit: git(root, ["rev-list", "--max-parents=0", "HEAD"])?.split("\n").at(-1) ?? "",
    lockHash: lockHash(root),
    ...(install === undefined ? {} : { install }),
  };
}

// --- what the scheduler knows of each host ---

/** The last probe of a host, in `hosts/<name>.json`, valid until `until`. */
interface Probe {
  until: number;
  free: number;
  busy?: string;
}

const PROBE_SECONDS = 15;
const DOWN_SECONDS = 120;
/** A host that refused a job it was offered rests this long. */
const REST_SECONDS = 60;
/** Copy time assumed before the first copy to a host. */
const SYNC_SECONDS = 10;

const probeFile = (store: string, name: string): string => join(store, "hosts", `${name}.json`);
const syncFile = (store: string, name: string): string => join(store, "hosts", `${name}.sync`);

/** A probe file, or undefined when it is unreadable or has another shape. */
function parseProbe(text: string): Probe | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const answer = probeAnswer(value);
  const until: unknown =
    typeof value === "object" && value !== null ? Reflect.get(value, "until") : undefined;
  return answer === undefined || typeof until !== "number" ? undefined : { ...answer, until };
}

function parseSyncSeconds(text: string | undefined): number {
  if (text === undefined || text.trim() === "") return SYNC_SECONDS;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : SYNC_SECONDS;
}

/**
 * The host's last probe, or a fresh one when it is older than 15 seconds (2 minutes for a host
 * that was down). One process probes while the others read the old answer.
 */
async function probeHost(
  store: string,
  h: Host,
  transport: Transport,
  now: number,
): Promise<Probe> {
  const file = probeFile(store, h.name);
  // No probe yet.
  const cached = await readFile(file, "utf8").then(parseProbe, () => undefined);
  if (cached !== undefined && cached.until > now) return cached;
  const lock = `${file}.probing`;
  const probing = cached ?? { until: 0, free: 0, busy: "being probed" };
  // No lock: nobody probes. A prober that died leaves its lock, so an old one is taken over.
  const age = await stat(lock).then(
    (s) => now - s.mtimeMs / 1000,
    () => undefined,
  );
  if (age !== undefined && age < 30) return probing;
  if (age !== undefined) await rm(lock, { force: true });
  try {
    await (await open(lock, "wx")).close();
  } catch {
    return probing; // another process took the lock first
  }
  try {
    const answer = await transport.probe(h).then(
      (p) => ({ ...p, until: now + PROBE_SECONDS }),
      (error: Error) => ({ until: now + DOWN_SECONDS, free: 0, busy: `down: ${error.message}` }),
    );
    await writeAtomic(file, JSON.stringify(answer)).catch(() => {
      // The answer still counts for this look; the next one probes again.
    });
    return answer;
  } finally {
    await rm(lock, { force: true });
  }
}

/** Keeps `h` out of the schedule for a minute after it refused a job. */
export async function rest(store: string, h: Host, why: string, now: number): Promise<void> {
  await mkdir(join(store, "hosts"), { recursive: true });
  await writeAtomic(
    probeFile(store, h.name),
    JSON.stringify({ until: now + REST_SECONDS, free: 0, busy: why }),
  );
}

/** The hosts as `schedule()` reads them, from probes up to 15 seconds old. */
export async function hostStates(
  store: string,
  config: RemoteConfig,
  transport: (h: Host) => Transport,
  now: number,
): Promise<QueueState["hosts"]> {
  await mkdir(join(store, "hosts"), { recursive: true });
  return Promise.all(
    config.hosts.map(async (h) => {
      const probe = await probeHost(store, h, transport(h), now);
      // No copy to this host yet.
      const sync = await readFile(syncFile(store, h.name), "utf8").catch(() => undefined);
      return {
        name: h.name,
        slots: h.slots,
        running: h.slots - probe.free,
        ...(probe.busy === undefined ? {} : { busy: probe.busy }),
        syncSeconds: parseSyncSeconds(sync),
        speed: h.speed,
      };
    }),
  );
}

/**
 * A probe up to 15 seconds old misses the newest jobs, and a host's slots also hold jobs from
 * other machines, so a host runs the larger of what its probe found and what runs there from here.
 */
export function withOurs(hosts: QueueState["hosts"], running: Job[]): QueueState["hosts"] {
  return hosts.map((h) => ({
    ...h,
    running: Math.max(h.running, running.filter((job) => job.where === h.name).length),
  }));
}

let ssh: Transport | undefined;

/**
 * ssh for a host at an ssh destination. A host whose address is an absolute folder that ends in its
 * name stands in for a host on this machine, with that folder as its home; tests run hosts so.
 */
export function transportFor(h: Host): Transport {
  if (isAbsolute(h.address)) return localTransport(dirname(h.address));
  ssh ??= sshTransport();
  return ssh;
}

// --- one run on a host ---

/** host.ts exits 206 when the output shows what the mirror or the host lacked, such as git metadata or a browser. */
const ENVIRONMENT_EXIT = 206;
const TIMEOUT_EXIT = 124;
/** The job ran, but what it wrote did not come back intact. */
const COPY_BACK_EXIT = 74;

interface RemoteResult {
  exit: number;
  attempt: Job["attempts"][number];
  /** Why the job should run here instead; then `exit` is not the job's answer. */
  rerun?: "not started" | "environment";
  /** Seconds the command ran, the span the time limit covers; unset when it never started. */
  ran?: number;
}

export interface RemoteRun {
  done: Promise<RemoteResult>;
  stop(): void;
}

/**
 * Whether a remote result should be confirmed here. A job that did not start goes back to the
 * queue, and one that failed for something the mirror lacks runs here; the trust table decides
 * the other failures.
 */
function rerunFor(started: boolean, exit: number): RemoteResult["rerun"] {
  if (!started) return "not started";
  return exit === ENVIRONMENT_EXIT ? "environment" : undefined;
}

/** How Node and a compiler name a package they did not find, and Node the file that imports it. */
const MISSING_PACKAGE =
  /Cannot find (?:package|module) '((?:@[\w.-]+\/)?[\w-][\w.-]*)[^'\n]*'(?: imported from ([^\r\n]+))?/g;

/** How Node, a shell or a command line tool, and Playwright name a path they did not find. */
const MISSING_PATH =
  /ENOENT: no such file or directory, \w+ '([^'\n]+)'|: (?:cannot open )?([^\r\n:]+): No such file|Executable doesn't exist at ([^\r\n]+)/g;
const TAIL_LENGTH = 100_000;

/**
 * A path or package the failed job could not find on the host although this checkout has it. The
 * mirror gets every file except the withheld ones, so the job missed a withheld file. A job
 * that writes a new file names a path neither side has: then it missed the file's git-ignored
 * folder, which only this checkout has.
 */
function withheld(mirror: Mirror, tail: string): string | undefined {
  for (const [, node, shell, browser] of tail.matchAll(MISSING_PATH)) {
    const path = (node ?? shell ?? browser)!;
    const here = resolve(mirror.cwd, path);
    if (relative(mirror.root, here).startsWith("..")) continue;
    if (existsSync(here)) return path;
    const folder = dirname(here);
    if (existsSync(folder) && git(mirror.root, ["check-ignore", "-q", folder]) !== undefined)
      return dirname(path);
  }
  // An install on the host does not make a package this checkout built or links from another one.
  for (const [, name, importer] of tail.matchAll(MISSING_PACKAGE)) {
    const from = importer === undefined ? mirror.cwd : dirname(importer);
    for (let dir = from; !relative(mirror.root, dir).startsWith(".."); dir = dirname(dir))
      if (existsSync(join(dir, "node_modules", name!))) return `the package ${name}`;
  }
  return undefined;
}

/** What made a job fail on the host that says nothing about the code. */
function hostLacked(h: Host, mirror: Mirror, exit: number, tail: string): string | undefined {
  const missing = withheld(mirror, tail);
  if (missing !== undefined)
    return `the job did not find ${missing} on ${h.name}: this checkout has it, but git-ignored files and caches are not copied to a host`;
  // How env and every shell say that a program is missing.
  if (exit === 127) return `the job did not find a program on ${h.name} (exit 127)`;
  return undefined;
}

/**
 * Copies the checkout to `h`, runs the job there under its time limit, and copies back the files
 * it wrote, checking each one's checksum. `say` receives fleetjobs' own lines for the job's stderr.
 */
export function runRemote(run: {
  store: string;
  job: Job;
  host: Host;
  mirror: Mirror;
  transport: Transport;
  out: Sinks;
  say: (line: string) => void;
  /** Sets the budget clock after copy-in and clears it before copy-back. */
  onRun?: (startedAt: number | undefined) => Promise<void>;
}): RemoteRun {
  const { store, job, host: h, mirror, transport, out, say, onRun } = run;
  const controller = new AbortController();
  let stopped = false;
  const done = (async (): Promise<RemoteResult> => {
    const started = Date.now();
    const attempt = (exit: number, why?: string): Job["attempts"][number] => ({
      where: h.name,
      exit,
      seconds: (Date.now() - started) / 1000,
      ...(why === undefined ? {} : { why }),
    });
    const cancelled = () => ({ exit: 130, attempt: attempt(130, "cancelled") });
    say(
      `this runs on ${h.name}, which finishes it first: a mirror of ${mirror.root} with your uncommitted changes, without node_modules, .git and .env files. Files it writes are copied back.`,
    );
    try {
      await transport.sync(h, mirror);
    } catch (error) {
      if (stopped) return cancelled();
      say(
        `copying the checkout to ${h.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { exit: 208, attempt: attempt(208, "copy failed"), rerun: "not started" };
    }
    await writeAtomic(syncFile(store, h.name), String((Date.now() - started) / 1000)).catch(() => {
      // The last copy's time only improves the next estimate.
    });
    if (stopped) return cancelled();
    const ranAt = Date.now();
    void onRun?.(ranAt / 1000);
    let timedOut = false;
    const limit =
      job.max > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, job.max * 1000)
        : undefined;
    let tail = "";
    const keep =
      (sink: Sinks[keyof Sinks]): Sinks[keyof Sinks] =>
      (chunk) => {
        tail += Buffer.from(chunk).toString();
        if (tail.length > 2 * TAIL_LENGTH) tail = tail.slice(-TAIL_LENGTH);
        return sink(chunk);
      };
    // A result lookup has its own timeout after ssh closes.
    let closedAt: number | undefined;
    const sinks = {
      stdout: keep(out.stdout),
      stderr: keep(out.stderr),
      onClose() {
        closedAt = Date.now();
        clearTimeout(limit);
      },
    };
    const result = await transport.run(h, mirror, job.argv, sinks, controller.signal, job.env);
    clearTimeout(limit);
    const ran = ((closedAt ?? Date.now()) - ranAt) / 1000;
    await onRun?.(undefined);
    if (stopped) return { ...cancelled(), ran };
    if (timedOut) {
      say(
        `stopped after ${job.max}s because FLEETJOBS_MAX is ${job.max}s. If it needs longer, rerun with a higher FLEETJOBS_MAX; if it hung, find out why.`,
      );
      return { exit: TIMEOUT_EXIT, attempt: attempt(TIMEOUT_EXIT, "timeout"), ran };
    }
    const rerun = rerunFor(result.started, result.exit);
    if (rerun !== undefined)
      return { exit: result.exit, attempt: attempt(result.exit, rerun), rerun, ran };
    const lacked =
      result.exit === 0 || result.exit === 137
        ? undefined
        : hostLacked(h, mirror, result.exit, tail);
    if (lacked !== undefined) {
      say(`${lacked}; running it locally instead`);
      return {
        exit: result.exit,
        attempt: attempt(result.exit, "environment"),
        rerun: "environment",
        ran,
      };
    }
    const copyBack = (retry: boolean): ReturnType<Transport["fetch"]> =>
      transport
        .fetch(h, mirror, retry)
        .catch((error: Error) => ({ ok: false, files: 0, why: error.message }));
    let fetched = await copyBack(false);
    // A connection that dropped, or a file another job here rewrote meanwhile, can pass the second time.
    if (!fetched.ok && !stopped) {
      say(
        `copying back what the job wrote on ${h.name} failed (${fetched.why}); trying once more.`,
      );
      fetched = await copyBack(true);
    }
    if (!fetched.ok) {
      say(
        `the files the job wrote on ${h.name} did not come back intact (${fetched.why}), so fleetjobs returns ${result.exit === 0 ? COPY_BACK_EXIT : result.exit}.`,
      );
      const exit = result.exit === 0 ? COPY_BACK_EXIT : result.exit;
      return { exit, attempt: attempt(exit, "copy-back failed"), ran };
    }
    if (fetched.files > 0) say(`copied back ${fetched.files} file(s) the job wrote on ${h.name}.`);
    return { exit: result.exit, attempt: attempt(result.exit), ran };
  })();
  return {
    done,
    stop: () => {
      stopped = true;
      controller.abort();
    },
  };
}
