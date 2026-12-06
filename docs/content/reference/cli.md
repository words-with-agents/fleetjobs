---
title: Command line
description: Every heavy and fleetjobs command and flag, with what each one prints and the exit code it returns to the caller.
navigation.order: 1
icon: i-lucide-terminal
---

`heavy` and `fleetjobs` are the same program.

| Command | What it does |
| --- | --- |
| `heavy <cmd>` | Run a command, wait for it, return its exit code |
| `heavy submit <cmd>` | Queue a command and print its job id |
| `heavy wait <id>` | Wait for a job and return its exit code |
| `heavy cancel <id>` | Stop a job |
| `heavy status` | List queued, running and recent jobs |
| `heavy night [list\|accept\|reject\|show\|run]` | Manage the night queue. With no word, `list` |
| `heavy replay` | Run the scheduler over a log of past jobs |

`heavy` reads its own flags before the command's first word, so the command keeps its own: `heavy --light pnpm test --run` passes `--run` to `pnpm`. Any first word that is not one of the names above starts a command to run.

| Flag | What it does |
| --- | --- |
| `--light` | Use the light lane |
| `--log <file>` | With `replay`, a log to read; repeat it for more. By default `replay` reads `~/.cache/heavy.log*`, `~/.cache/heavy-remote.log` and the store's `log/jobs.jsonl` |
| `--policy <name>` | With `replay`, `bash` (the default) or `default` |
| `--from <day>` | With `replay`, the first day to replay, as `YYYY-MM-DD` |
| `--to <day>` | With `replay`, the last day to replay, as `YYYY-MM-DD` |
| `--host <name:slots>` | With `replay`, a host the `default` policy may use; repeat it for more |
| `--json` | Print the document as JSON |
| `--help`, `-h` | Print the usage |
| `--version` | Print the version |

## Commands

### `heavy <cmd>`

Queues the command in the heavy lane, or in the light lane with `--light`, and streams its output. stdout and stderr stay apart, and heavy's own lines go to stderr. The return value is the command's exit code. Ctrl-C cancels the job and exits 130. A `TERM` or `HUP` to `heavy` leaves the job running. If the same command is already queued or running in the same folder, `heavy` follows that job and says so.

### `heavy submit [--light] <cmd>`

Queues the command and prints its job id on stdout. It returns once the job has an owner.

### `heavy wait <id>`

Streams the job's output from its start and returns its exit code. It fails with exit 1 for an unknown id, and when the job lost its supervisor.

### `heavy cancel <id>`

Stops the job and waits for its record to be done.

### `heavy status [--json]`

Lists the queued and running jobs and the ones that ended in the last 10 minutes, one per line: id, state or `exit <code>`, time in that state, lane, folder and command. With `--json` it prints `fleetjobs/status@1`, which holds the [job records](/reference/job).

### `heavy night`

`list` prints each queued job, `show <id>` its state and the last 60 lines of its output, `accept <id>` and `reject <id>` decide it, and `run` runs the queued and accepted ones. See [the night queue](/guide/night).

### `heavy replay`

Runs the scheduler over a log of past jobs and compares the simulated waits with the logged ones, for each lane and each day. `--policy bash` follows the rules the logs show, and `--policy default` places jobs where they finish first, on the hosts you give with `--host`. With `--json` it prints `fleetjobs/replay@1`.

```sh
heavy replay --policy default --host build-box:2 --from 2026-11-27
```

## Exit codes

A command run through `heavy <cmd>` returns the exit code of `<cmd>`. These are heavy's own:

| Code | Meaning |
| --- | --- |
| `1` | The call failed, for example an unknown job id |
| `2` | The invocation is wrong, such as an unknown flag. The next line names the fix |
| `74` | A job passed on a host, but the files it wrote did not come back intact |
| `75` | Nobody waited for the job, so it left the queue |
| `64` | `heavy` refuses the command: `pnpm store prune` without `HEAVY_MAINTENANCE` set |
| `124` | The job passed its time limit |
| `130` | The job was cancelled |
| `137` | The job was killed for memory | Run `heavy --help` for the same list as this page.
