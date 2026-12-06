import { afterEach, describe, expect, it } from "vite-plus/test";
import { sandbox, until, type Sandbox } from "./heavy.ts";

let box: Sandbox;
afterEach(() => box.dispose());

describe("run and exit codes", () => {
  it("prints the command's output and returns 0 in the light lane", async () => {
    box = sandbox();
    const result = await box.run(["--light", "sh", "-c", "echo ok"]);
    expect(result.stdout.trim()).toBe("ok");
    expect(result.code).toBe(0);
  });

  it("returns the command's exit code", async () => {
    box = sandbox();
    expect((await box.run(["sh", "-c", "exit 3"])).code).toBe(3);
  });

  it("makes one record for two concurrent runs of the same command in one folder", async () => {
    box = sandbox();
    const results = await Promise.all([box.run(["sleep", "5"]), box.run(["sleep", "5"])]);
    expect(results.map((r) => r.code)).toEqual([0, 0]);
    expect(box.jobs().filter((job) => job.argv.join(" ") === "sleep 5")).toHaveLength(1);
  });
});

describe("submit and wait", () => {
  it("submits in under a second and waits for the exit", async () => {
    box = sandbox();
    const started = Date.now();
    const submitted = await box.run(["submit", "--light", "sh", "-c", "sleep 2; exit 4"]);
    expect(Date.now() - started).toBeLessThan(1000);
    const id = submitted.stdout.trim();
    expect(id).toMatch(/^[0-9a-f]{10}$/);
    expect((await box.run(["wait", id])).code).toBe(4);
  });

  it("leaves the job running when the blocking client gets TERM", async () => {
    box = sandbox();
    const client = box.start(["sh", "-c", "sleep 3; exit 7"]);
    const id = await until(() => box.jobs().find((job) => job.state === "running")?.id);
    client.kill("SIGTERM");
    await new Promise((resolve) => client.on("close", resolve));
    expect(box.jobs().find((job) => job.id === id)?.state).toBe("running");
    expect((await box.run(["wait", id])).code).toBe(7);
  });
});
