import { spawnSync } from "node:child_process";
import type { Machine } from "./local.ts";

type Manager = Pick<Machine, "env" | "uid" | "systemctl">;

export const runtimeEnv = (machine: Pick<Manager, "env" | "uid">): NodeJS.ProcessEnv => ({
  ...machine.env,
  XDG_RUNTIME_DIR: machine.env.XDG_RUNTIME_DIR ?? `/run/user/${machine.uid}`,
});

function systemctl(machine: Manager, timeout: number, ...args: string[]) {
  return spawnSync(machine.systemctl, ["--user", ...args], {
    env: runtimeEnv(machine),
    encoding: "utf8",
    timeout,
  });
}

export function signalScope(
  machine: Manager,
  unit: string,
  signal: NodeJS.Signals,
  timeout: number,
): boolean {
  return systemctl(machine, timeout, "kill", `--signal=${signal}`, unit).status === 0;
}

/** A bus error does not mean the last process left the scope. */
export function scopeActive(machine: Manager, unit: string, timeout: number): boolean | undefined {
  const { status, stdout } = systemctl(machine, timeout, "is-active", unit);
  if (status === 4 || (status === 3 && /^(inactive|failed|unknown)$/.test(stdout.trim())))
    return false;
  if (status === 0 || status === 3) return true;
  return undefined;
}
