// Scenario D of the skills repository's oom-test.sh: the agent runs a 700 MB hog through fj in
// a throwaway app-oomtest.slice (MemoryMax 1G), so only that scope is at risk.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { bin } from "./fj.ts";

const skills = process.env.FLEETJOBS_SKILLS ?? join(homedir(), "onmax/skills");
const script = spawnSync(
  "git",
  ["-C", skills, "show", "origin/main:skills/fleet/slimbook/oom-test.sh"],
  { encoding: "utf8" },
);

it.skipIf(script.status !== 0)(
  "exits 137, retries once and queues the job for the night",
  { timeout: 180_000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetjobs-oom-"));
    try {
      writeFileSync(join(dir, "oom-test.sh"), script.stdout);
      writeFileSync(join(dir, "config.json"), "{}");
      const result = spawnSync("bash", [join(dir, "oom-test.sh"), "D"], {
        encoding: "utf8",
        env: {
          ...process.env,
          FLEETJOBS_BIN: bin,
          OOMTEST_DIR: join(dir, "work"),
          FLEETJOBS_CONFIG: join(dir, "config.json"),
        },
      });
      expect(result.stdout).toContain("tool exit 137");
      expect(result.stdout).toContain("fleetjobs: exit 137: Slimbook ran short of memory");
      expect(result.stdout).toContain("fleetjobs: retrying now.");
      expect(result.stdout).toContain("fleetjobs: not retrying again. Queued for tonight");
      expect(result.stdout).toContain("agent heartbeat: alive");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
