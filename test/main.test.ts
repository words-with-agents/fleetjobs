import { expect, it } from "vite-plus/test";
import { main } from "../src/main.ts";

it("fails a command that is not built yet", async () => {
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await main(["status"])).not.toBe(0);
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
  expect(text).toContain("heavy submit");
});
