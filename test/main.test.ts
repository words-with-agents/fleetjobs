import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cancel, status, submit } from "../src/index.ts";
import { settle } from "./settle.ts";
import { elapsedText, limitText, notFound, refusal } from "../src/local.ts";
import { main } from "../src/main.ts";

beforeEach(() => {
  vi.stubEnv("FLEETJOBS_MAINTENANCE", undefined);
  return () => {
    vi.unstubAllEnvs();
  };
});

it("fails a command that is not built yet", async () => {
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await main(["night", "show"])).not.toBe(0);
  } finally {
    process.stderr.write = stderr;
  }
});

it("prints usage for --help", async () => {
  const stdout = process.stdout.write.bind(process.stdout);
  let text = "";
  process.stdout.write = ((chunk: string) => (
    (text += chunk),
    true
  )) as typeof process.stdout.write;
  try {
    expect(await main(["--help"])).toBe(0);
  } finally {
    process.stdout.write = stdout;
  }
  expect(text).toContain("fj submit");
  expect(text).toContain("FLEETJOBS_NIGHT_RUN=1");
  expect(text).toContain("FLEETJOBS_LOCAL=1 to keep it here");
  expect(text).toContain("retried once if memory frees up in time");
  // How long a queued job is kept has to be where callers look first.
  expect(text).toContain("A job from fj submit stays in the queue until it runs");
});

it("prints the version for --version alongside reader flags", async () => {
  const stdout = process.stdout.write.bind(process.stdout);
  let text = "";
  process.stdout.write = ((chunk: string) => (
    (text += chunk),
    true
  )) as typeof process.stdout.write;
  try {
    expect(await main(["--version", "--format", "agent"])).toBe(0);
  } finally {
    process.stdout.write = stdout;
  }
  expect(text.trim()).toMatch(/^\d+\.\d+\.\d+/);
});

it("treats a subcommand name after -- as the command to run", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    expect(await main(["--", "status"])).toBe(127);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

it.each([
  ["extra arg on status", ["status", "extra"]],
  [
    "extra arg on replay",
    ["replay", "--log", new URL("fixtures/jobs.jsonl", import.meta.url).pathname, "extra"],
  ],
  ["--light on status", ["status", "--light"]],
  ["--from on status", ["status", "--from", "2026-01-01"]],
  ["--light on wait", ["wait", "abc", "--light"]],
  ["--from on run", ["--from", "2026-01-01", "fj-test-no-such-command"]],
])("exits 2 for %s", async (_, argv) => {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    expect(await main(argv)).toBe(2);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
});

it("replays a log as JSON", async () => {
  const stdout = process.stdout.write.bind(process.stdout);
  let text = "";
  process.stdout.write = ((chunk: string) => (
    (text += chunk),
    true
  )) as typeof process.stdout.write;
  const log = new URL("fixtures/jobs.jsonl", import.meta.url).pathname;
  try {
    expect(await main(["replay", "--log", log, "--json"])).toBe(0);
  } finally {
    process.stdout.write = stdout;
  }
  expect(JSON.parse(text)).toMatchObject({ schema: "fleetjobs/replay@2", parsed: { jobs: 2 } });
});

it.each([
  { bounds: ["--from", "2026-02-29"], code: 2 },
  { bounds: ["--to", "2026-2-01"], code: 2 },
  { bounds: ["--from", "2026-12-02", "--to", "2026-12-01"], code: 2 },
  { bounds: ["--from", "2024-02-29", "--to", "2024-02-29"], code: 0 },
])("exits $code for replay $bounds", async ({ bounds, code }) => {
  const log = new URL("fixtures/jobs.jsonl", import.meta.url).pathname;
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    expect(await main(["replay", "--log", log, "--json", ...bounds])).toBe(code);
  } finally {
    stdout.mockRestore();
  }
});

describe("refused commands", () => {
  it.each([
    ["run", ["pnpm", "store", "prune"]],
    ["submit", ["pnpm", "store", "prune"]],
    ["run", ["sh", "-c", "pnpm store prune"]],
  ])("exits 64 for pnpm store prune (%s)", async (name, argv) => {
    const stderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await main(name === "submit" ? ["submit", ...argv] : argv)).toBe(64);
    } finally {
      process.stderr.write = stderr;
    }
  });

  it("checks the script after shell options even when -m enables job control", () => {
    for (const prefix of [
      [],
      ["env"],
      ["nice"],
      ["env", "-C", "test"],
      ["env", "-u", "test"],
      ["env", "--unset", "test"],
      ["env", "TEST_DIR=/project/test"],
      ["pnpm", "exec"],
      ["timeout", "20"],
      ["env", "CI=1", "timeout", "20"],
    ]) {
      const positional = [...prefix, "bash", "-c", 'eval "$1"', "-t", "pnpm store prune"];
      expect(refusal(positional, {})).toBeDefined();
      const shell = [...prefix, "bash", "-c", "-m"];
      expect(refusal([...shell, "pnpm store prune"], {})).toBeDefined();
      expect(refusal([...shell, 'vitest -t "mentions pnpm store prune"'], {})).toBeUndefined();
      expect(refusal([...shell, 'git commit -m "mentions pnpm store prune"'], {})).toBeUndefined();
    }
    for (const prefix of [
      ["nice", "bash", "-t"],
      ["unshare", "-u", "bash"],
      ["env", "-u", "test", "unshare", "-C", "bash"],
      ["pnpm", "--filter", "./packages/jest", "exec", "bash"],
      ["pnpm", "--reporter", "silent", "--filter", "test", "exec", "bash"],
      ["pnpm", "--workspace-concurrency", "2", "--filter-prod", "test", "exec", "bash"],
      ["pnpm", "--store-dir", "foo", "-F", "test", "exec", "bash"],
      ["pnpm", "recursive", "-F", "test", "exec", "bash"],
      ["pnpm", "--dir", "./packages/jest", "exec", "bash"],
      ["pnpm", "--filter-prod", "mocha", "exec", "bash"],
      ["pnpm", "-F", "mocha", "exec", "bash"],
    ])
      expect(
        refusal([...prefix, "-c", 'pnpm "$1" "$2"', "-t", "store", "prune"], {}),
      ).toBeDefined();
    expect(
      refusal(["env", "bash", "-o", "pipefail", "-c", "-m", "pnpm store prune"], {}),
    ).toBeDefined();
    expect(refusal(["/bin/bash", "-m", "-lc", "pnpm store prune"], {})).toBeDefined();
  });

  it("does not mistake a test name for a store command", () => {
    for (const [runner, flag] of [
      ["vitest", "-t"],
      ["jest", "-t"],
      ["mocha", "--grep"],
    ] as const)
      expect(refusal([runner, "test/bash", flag, "mentions pnpm store prune"], {})).toBeUndefined();
    expect(
      refusal(
        ["vitest", "test/bash", "-c", "vitest.config.ts", "-t", "mentions pnpm store prune"],
        {},
      ),
    ).toBeUndefined();
    expect(
      refusal(["mocha", "test/bash", "test/api", "--grep", "mentions pnpm store prune"], {}),
    ).toBeUndefined();
    expect(
      refusal(["pnpm", "-C", "test/bash", "exec", "jest", "-t", "mentions pnpm store prune"], {}),
    ).toBeUndefined();
    expect(refusal(["vitest", "-t", "refuses pnpm store prune"], {})).toBeUndefined();
    expect(refusal(["env", "-u", "bash", "jest", "-t", "pnpm store prune"], {})).toBeUndefined();
    expect(refusal(["vitest", "--testNamePattern=refuses pnpm store prune"], {})).toBeUndefined();
  });

  it("lets the maintenance timer through", () => {
    expect(refusal(["pnpm", "store", "prune"], { FLEETJOBS_MAINTENANCE: "1" })).toBeUndefined();
    expect(refusal(["pnpm", "store", "status"], {})).toBeUndefined();
  });
});

describe("commands that do not exist", () => {
  it("refuses a missing light submission without configured hosts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fleetjobs-"));
    vi.stubEnv("FLEETJOBS_DIR", dir);
    vi.stubEnv("FLEETJOBS_REMOTE", "1");
    vi.stubEnv("FLEETJOBS_CONFIG", join(dir, "config.json"));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await main(["--light", "submit", "fj-test-no-such-command"])).toBe(127);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      await settle(dir);
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names the Forgejo CLI for its subcommands", () => {
    expect(notFound(["version"], "/", { PATH: "/usr/bin:/bin" })).toBe(
      "fj: version: command not found. fj here is fleetjobs, not the Forgejo CLI.",
    );
    expect(notFound(["nope-xyz"], "/", { PATH: "/usr/bin:/bin" })).toBe(
      "fj: nope-xyz: command not found",
    );
  });

  it("lets commands on PATH and executable paths through", () => {
    expect(notFound(["sh", "-c", "true"], "/", { PATH: "/usr/bin:/bin" })).toBeUndefined();
    expect(notFound(["./sh"], "/bin", { PATH: "" })).toBeUndefined();
  });

  it("uses the system search path only when PATH is unset", () => {
    expect(notFound(["true"], "/", {})).toBeUndefined();
    expect(notFound(["true"], "/", { PATH: "" })).toContain("command not found");
  });

  it("rejects directories both as explicit paths and as PATH candidates", () => {
    expect(notFound(["/usr/bin"], "/", {})).toContain("command not found");
    expect(notFound(["bin"], "/", { PATH: "/usr" })).toContain("command not found");
  });

  it("exits 127 without queueing", async () => {
    const stderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await main(["auth", "list"])).toBe(127);
    } finally {
      process.stderr.write = stderr;
    }
  });
});

describe("structured JSON failure output", () => {
  async function captureMain(argv: readonly string[]) {
    let stdout = "";
    let stderr = "";
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      stderr += String(chunk);
      return true;
    }) as typeof process.stderr.write);
    try {
      const code = await main(argv);
      return { code, stdout, stderr };
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it("emits a structured JSON error on stderr for refused commands (exit 64)", async () => {
    const res = await captureMain(["--json", "pnpm", "store", "prune"]);
    expect(res.code).toBe(64);
    expect(res.stdout).toBe("");
    expect(JSON.parse(res.stderr)).toMatchObject({
      schema: "fleetjobs/result@1",
      status: "failed",
      error: { message: expect.stringContaining("pnpm store prune") },
    });
  });

  it("emits a structured JSON error on stderr for missing commands (exit 127)", async () => {
    const res = await captureMain(["--json", "fj-test-no-such-command"]);
    expect(res.code).toBe(127);
    expect(res.stdout).toBe("");
    expect(JSON.parse(res.stderr)).toMatchObject({
      schema: "fleetjobs/result@1",
      status: "failed",
      error: { message: expect.stringContaining("fj-test-no-such-command") },
    });
  });

  it("emits a structured JSON error for bare --json while preserving text usage", async () => {
    const jsonRes = await captureMain(["--json"]);
    expect(jsonRes.code).toBe(2);
    expect(jsonRes.stdout).toBe("");
    expect(JSON.parse(jsonRes.stderr)).toMatchObject({
      schema: "fleetjobs/result@1",
      status: "failed",
      error: {
        message: "fleetjobs needs a command.",
        fix: expect.stringContaining("--help"),
      },
    });

    const textRes = await captureMain(["--format", "text"]);
    expect(textRes.code).toBe(2);
    expect(textRes.stdout).toContain("Usage:");
    expect(textRes.stderr).toBe("");
  });

  it("preserves human text failure output for refused and missing commands", async () => {
    const refused = await captureMain(["--format", "text", "pnpm", "store", "prune"]);
    expect(refused.code).toBe(64);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("pnpm store prune");

    const missing = await captureMain(["--format", "text", "fj-test-no-such-command"]);
    expect(missing.code).toBe(127);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("fj-test-no-such-command");
  });

  it("points callers without a job id at fj status on stdout", async () => {
    const res = await captureMain(["cancel", "--json"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toBe("");
    expect(JSON.parse(res.stdout).error.message).toContain("fj status");
  });

  it("writes cancel --json failures to stdout and points unknown jobs at fj status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fleetjobs-"));
    process.env.FLEETJOBS_DIR = dir;
    try {
      const jsonRes = await captureMain(["cancel", "no-such-job", "--json"]);
      expect(jsonRes.code).toBe(1);
      expect(jsonRes.stderr).toBe("");
      expect(JSON.parse(jsonRes.stdout)).toMatchObject({
        schema: "fleetjobs/result@1",
        status: "failed",
        error: { message: expect.stringContaining("fj status") },
      });

      const textRes = await captureMain(["cancel", "no-such-job", "--format", "text"]);
      expect(textRes.code).toBe(1);
      expect(textRes.stderr).toContain("fj status");
    } finally {
      delete process.env.FLEETJOBS_DIR;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps --help lines within 80 columns", async () => {
    const res = await captureMain(["--help"]);
    expect(res.code).toBe(0);
    for (const line of res.stdout.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });
});

describe("time against the limit", () => {
  it("writes the limit and the elapsed share", () => {
    expect(limitText(1200)).toBe("20m");
    expect(limitText(90)).toBe("1m30s");
    expect(limitText(0)).toBe("no limit");
    expect(elapsedText(190, 1200)).toBe("3m10s of 20m (16%)");
    expect(elapsedText(5, 0)).toBe("5s");
  });

  it("shows elapsed against the limit for a running job in fj status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fleetjobs-"));
    process.env.FLEETJOBS_DIR = dir;
    const stdout = process.stdout.write.bind(process.stdout);
    let text = "";
    process.stdout.write = ((chunk: string) => (
      (text += chunk),
      true
    )) as typeof process.stdout.write;
    try {
      const id = await submit(["sleep", "30"], { cwd: dir });
      await until(async () => (await status()).some((job) => job.commandStartedAt !== undefined));
      expect(await main(["status"])).toBe(0);
      expect(text).toMatch(new RegExp(`${id}  running\\s+\\d+s of 20m`));
      await cancel(id);
    } finally {
      process.stdout.write = stdout;
      await settle(dir);
      delete process.env.FLEETJOBS_DIR;
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await check()); i++) await sleep(50);
}
