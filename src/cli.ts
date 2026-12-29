#!/usr/bin/env node
// `--version` answers before anything else loads, so it stays fast; every other run imports the rest.
import { version } from "./version.ts";

const argv = process.argv.slice(2);

// A reader such as `head` closes the pipe once it has enough. Leave as a SIGPIPE kill would,
// where Node would print a stack trace for the write that failed.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(141);
});

if (argv.length === 1 && argv[0] === "--version") {
  console.log(version());
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(argv);
}
