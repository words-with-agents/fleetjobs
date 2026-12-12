import { describe, expect, it } from "vite-plus/test";
import { notFound, refusal } from "../src/local.ts";
import { main } from "../src/main.ts";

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
});

it("replays a log as JSON", async () => {
  const stdout = process.stdout.write.bind(process.stdout);
  let text = "";
  process.stdout.write = ((chunk: string) => (
    (text += chunk),
    true
  )) as typeof process.stdout.write;
  const log = new URL("fixtures/heavy.log", import.meta.url).pathname;
  try {
    expect(await main(["replay", "--log", log, "--json"])).toBe(0);
  } finally {
    process.stdout.write = stdout;
  }
  expect(JSON.parse(text)).toMatchObject({ schema: "fleetjobs/replay@1", parsed: { jobs: 7 } });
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

  it("lets the maintenance timer through", () => {
    expect(refusal(["pnpm", "store", "prune"], { FLEETJOBS_MAINTENANCE: "1" })).toBeUndefined();
    expect(refusal(["pnpm", "store", "status"], {})).toBeUndefined();
  });
});

describe("commands that do not exist", () => {
  it("names the Forgejo CLI for its subcommands", () => {
    expect(notFound(["version"], "/", { PATH: "/usr/bin:/bin" })).toBe(
      "fj: version: command not found. fj here is fleetjobs, not the Forgejo CLI.",
    );
    expect(notFound(["nope-xyz"], "/", { PATH: "/usr/bin:/bin" })).toBe(
      "fj: nope-xyz: command not found",
    );
  });

  it("lets commands on PATH, executable paths and remote runs through", () => {
    expect(notFound(["sh", "-c", "true"], "/", { PATH: "/usr/bin:/bin" })).toBeUndefined();
    expect(notFound(["./sh"], "/bin", { PATH: "" })).toBeUndefined();
    expect(notFound(["nope-xyz"], "/", { PATH: "", FLEETJOBS_REMOTE: "1" })).toBeUndefined();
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
