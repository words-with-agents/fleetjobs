---
title: Trust
description: When a remote host result stands, when fleetjobs reruns it locally, what disagreements cost, and how to reset trust.json.
navigation.order: 7
icon: i-lucide-shield-check
---

A host can lack a tool or file in its mirror, or pass what fails here. Fleetjobs checks `trust.json` before sending work.

## When a host result reruns

| Host result | Action |
| --- | --- |
| Fails with an environment error (exit `206`: a job’s `git` or `docker` command found through `PATH` failed, or the output matches `not a git repository`, `/tmp/claude-<number>/`, Playwright's `Executable doesn't exist at <path>ms-playwright`, `spawn <program> ENOENT` or `spawnSync <program> ENOENT`, `: command not found`, `: <line>: <program>: not found` `connect ECONNREFUSED` with `127.0.0.1:<port>` or `::1:<port>`, or pnpm's `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`, when a `package.json` asks for a dependency the lockfile does not have) | Prints `fleetjobs: the job needs git metadata, docker, local /tmp files, a browser, dependencies newer than its lockfile or a program that <host> lacks; running it locally instead` and reruns locally as `confirm` |
| Fails and its output has Node's `ENOENT: no such file or directory, <call> '<path>'`, a shell's or a tool's `<path>: No such file`, or Playwright's `Executable doesn't exist at <path>`, for a path inside the checkout that exists on your computer, or a new file in a git-ignored folder that does | Prints `fleetjobs: the job did not find <path> on <host>: this checkout has it, but git-ignored files and caches are not copied to a host; running it locally instead` and reruns locally as `confirm` |
| Fails because Node or a compiler does not find a package that is in this checkout's `node_modules`, or ends with `127` (program not found) | Prints what `<host>` lacked and reruns locally as `confirm` |
| Reports exit `137` (usually killed for memory) | Stops with exit `137`, even after a disagreement |
| Reaches the time limit | Stops with exit `124`, even after a disagreement |
| Fails after a disagreement or while the table is unavailable | Reruns locally as class `confirm` |
| Fails for any other reason | Host exit code stands |
| Passes | Stands; about 2% rerun locally as class `sample` while this machine is idle |

Only `confirm` starts ahead of the queue, by 30 minutes; `sample` waits in normal order. After any rerun, the local exit code stands and stdout holds only the local run's output.

A disagreement happens when host and local pass/fail outcomes differ, adding `1` to `disagreements`. What stays local for 24 hours depends on the direction:

- **Failed on the host, passed here**: only that exact command. Later failures of the entry's other commands rerun locally, so their results stay right.
- **Passed on the host, failed here**: every command of the entry, because nothing would catch the next wrong pass.

A command that failed on the host with an environment error also stays local for 24 hours when it fails here too, without counting a disagreement: the host could not run it, so sending it again would only add a wasted run. It prints `the host could not run it, so this command stays here for a day.`

## The trust table

`trust.json` in the [store](/reference/job#the-store) maps `<40-character root commit> <first three command words>` to an entry (`pnpm test run src/a.test.ts` and `pnpm test run src/b.test.ts` share one key).

```json [~/.local/state/fleetjobs/trust.json]
{
  "3f2a9c18e4b702d51a904c8f6e1b2d7a3c9e041f pnpm test run": {
    "remotePass": 41,
    "remoteFail": 2,
    "disagreements": 1,
    "localOnlyCommands": { "[\"pnpm\",\"test\",\"run\",\"src/git.test.ts\"]": 1796600000 }
  }
}
```

`remotePass` and `remoteFail` count host outcomes. `localOnlyCommands` maps each JSON-encoded argument array, of a command that disagreed or that a host could not run, to its expiration time in epoch seconds. `localOnlyUntil` does the same for the whole entry. Delete a key or the file to reset. A missing file starts empty. An unreadable one keeps jobs local.

## Related

- [Placement](/guide/placement), how `confirm` and `sample` reruns are scheduled.
- [Runs on a host](/reference/host-runs), leave rules, copy exclusions, forwarded variables, and host busy thresholds.
