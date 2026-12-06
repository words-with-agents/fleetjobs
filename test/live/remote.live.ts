// Jobs on servarica with the local heavy slots at 0. Skipped when the host is unreachable.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { sandbox, type Sandbox } from "./heavy.ts";

const address = process.env.FLEETJOBS_LIVE_HOST ?? "servarica";
const ssh = (command: string) =>
  spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", address, command], {
    encoding: "utf8",
  });
const reachable = ssh("echo up").stdout.trim() === "up";
if (!reachable) console.warn(`live remote tests skipped: ${address} (servarica) is unreachable`);

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const build = `const fs=require("fs");fs.mkdirSync("dist",{recursive:true});fs.writeFileSync("dist/a.js","console.log(1)\\n");fs.writeFileSync("dist/b.bin",Buffer.from([0,1,2,255,254]))`;

let box: Sandbox;
let repo: string;

/** A git repository with an empty npm lockfile, so jobs may leave this machine. */
function makeRepo(scripts: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "fleetjobs-live-repo-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "live", version: "1.0.0", scripts }),
  );
  writeFileSync(
    join(root, "package-lock.json"),
    JSON.stringify({
      name: "live",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "live", version: "1.0.0" } },
    }),
  );
  writeFileSync(join(root, ".gitignore"), "dist\n");
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
  ])
    spawnSync("git", args, { cwd: root });
  return root;
}

describe.skipIf(!reachable)("on servarica", () => {
  afterEach(() => {
    box.dispose();
    ssh(`rm -rf ~/overflow/mirror${repo}`);
  });
  const setup = (scripts: Record<string, string>) => {
    box = sandbox({
      // idle adds a slot while this machine is idle, so it closes too.
      local: { heavy: 0, idle: 0 },
      hosts: [{ name: "servarica", address, slots: 2, speed: 1 }],
    });
    repo = makeRepo(scripts);
  };
  const ranOn = () => box.jobs().find((job) => job.argv[0] === "npm")?.where;

  it("runs a test there and returns 0", async () => {
    setup({ test: "node -e \"console.log('on',require('os').hostname())\"" });
    const result = await box.run(["npm", "test"], { cwd: repo });
    expect(result.code).toBe(0);
    expect(ranOn()).toBe("servarica");
  });

  it("returns the non-zero exit of a failing test", async () => {
    setup({ test: 'node -e "process.exit(5)"' });
    const result = await box.run(["npm", "test"], { cwd: repo });
    expect(result.code).toBe(5);
    expect(ranOn()).toBe("servarica");
  });

  it("brings dist back with matching checksums", async () => {
    setup({ build: `node -e '${build}'` });
    const result = await box.run(["npm", "run", "build"], { cwd: repo });
    expect(result.code).toBe(0);
    expect(ranOn()).toBe("servarica");
    const a = readFileSync(join(repo, "dist/a.js"));
    const b = readFileSync(join(repo, "dist/b.bin"));
    expect(sha(a)).toBe(sha("console.log(1)\n"));
    expect(sha(b)).toBe(sha(Buffer.from([0, 1, 2, 255, 254])));
    const remote = ssh(`cd ~/overflow/mirror${repo}/dist && sha256sum a.js b.bin`).stdout;
    expect(remote).toContain(`${sha(a)}  a.js`);
    expect(remote).toContain(`${sha(b)}  b.bin`);
  });
});
