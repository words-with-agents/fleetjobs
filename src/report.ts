import type { Sinks } from "./schema.ts";

/**
 * Passes a run's stderr on without the report host.ts ends it with, `\0<id> <exit>\n`, and returns
 * the exit it names. Only the very end of the stream counts: host.ts writes its report after the
 * job's output, so a line like it with anything behind it is the job's own output.
 */
export function resultFilter(id: string, sink: Sinks["stderr"]) {
  const mark = Buffer.from(`\0${id} `);
  const longest = mark.length + "255\n".length;
  let held: Buffer = Buffer.alloc(0);
  return {
    push(chunk: Buffer): void {
      held = Buffer.concat([held, chunk]);
      // The report can arrive in pieces, so a last part that may be one waits for the next chunk.
      const last = held.lastIndexOf(0);
      const cut = last !== -1 && held.length - last <= longest ? last : held.length;
      if (cut > 0) sink(held.subarray(0, cut));
      held = held.subarray(cut);
    },
    end(): number | undefined {
      const report =
        held.indexOf(mark) === 0 ? /^\0\S+ (\d+)\n$/.exec(held.toString("latin1")) : null;
      if (report === null && held.length > 0) sink(held);
      return report === null ? undefined : Number(report[1]);
    },
  };
}
