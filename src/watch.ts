// Wakes a polling loop early when a folder changes, so its period is only the longest wait.
import { type FSWatcher, watch } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** One change is several events, such as a create and a write; one look covers them. */
const SETTLE_MS = 10;

export interface DirWatch {
  /** Resolves when the folder changed since the last call resolved, or after `ms`. */
  next(ms: number): Promise<void>;
  close(): void;
}

/** `gapMs` is the least time between two looks, for a folder that changes without pause. */
export function watchDir(dir: string, gapMs: number): DirWatch {
  let changed = false;
  let last = 0;
  let wake: (() => void) | undefined;
  let watcher: FSWatcher | undefined;
  const close = (): void => watcher?.close();
  try {
    watcher = watch(dir, () => {
      changed = true;
      wake?.();
    });
    watcher.on("error", close);
  } catch {
    // The user has no inotify instance or watch left: the loop keeps its period.
  }
  return {
    async next(ms) {
      if (!changed)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      wake = undefined;
      if (changed) await sleep(Math.max(SETTLE_MS, last + gapMs - Date.now()));
      last = Date.now();
      // Cleared before the caller reads, so a change during its read wakes the next call.
      changed = false;
    },
    close,
  };
}
