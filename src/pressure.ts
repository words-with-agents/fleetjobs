import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The kernel's average over ten seconds, or five minutes, as a whole percent, or null if unavailable. */
export function readPressure(
  proc: string,
  resource: "cpu" | "io" | "memory",
  kind: "some" | "full",
  window: "avg10" | "avg300" = "avg10",
): number | null {
  let text: string;
  try {
    text = readFileSync(join(proc, "pressure", resource), "utf8");
  } catch {
    return null;
  }
  const line = text.split("\n").find((l) => l.startsWith(`${kind} `));
  const value = Math.floor(Number(new RegExp(`${window}=([\\d.]+)`).exec(line ?? "")?.[1]));
  return Number.isNaN(value) ? null : value;
}

export function localPressure(proc: string): {
  cpuSome: number | null;
  ioFull: number | null;
  memoryFull: number | null;
} {
  return {
    cpuSome: readPressure(proc, "cpu", "some"),
    ioFull: readPressure(proc, "io", "full"),
    memoryFull: readPressure(proc, "memory", "full"),
  };
}
