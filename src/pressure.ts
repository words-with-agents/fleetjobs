import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The kernel's ten-second average as a whole percent, or null if unavailable. */
export function readPressure(
  proc: string,
  resource: "cpu" | "io" | "memory",
  kind: "some" | "full",
): number | null {
  let text: string;
  try {
    text = readFileSync(join(proc, "pressure", resource), "utf8");
  } catch {
    return null;
  }
  const line = text.split("\n").find((l) => l.startsWith(`${kind} `));
  const value = Math.floor(Number(/avg10=([\d.]+)/.exec(line ?? "")?.[1]));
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
