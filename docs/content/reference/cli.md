---
title: Command line
description: Every fleetjobs command and flag, with what each one prints and the exit code it returns to the caller.
navigation.order: 1
icon: i-lucide-terminal
---

`fleetjobs` and `fj` are the same program.

| Command | What it does |
| --- | --- |
| `fj <cmd>` | Run a command, wait for it, return its exit code |
| `fj submit <cmd>` | Queue a command and print its job id |
| `fj wait <id>` | Wait for a job and return its exit code |
| `fj cancel <id>` | Stop a job |
| `fj status` | List queued, running and recent jobs |
| `fj night [list\|accept\|reject\|show\|run]` | Manage the night queue. With no word, `list` |
| `fj replay` | Run the scheduler over the job log |

`fj` reads its own flags before the command's first word, so the command keeps its own: `fj --light pnpm test --run` passes `--run` to `pnpm`. Any first word that is not one of the names above starts a command to run.

| Flag | What it does |
| --- | --- |
| `--light` | Use the light lane |
| `--log <file>` | With `replay`, a job log to read; repeat it for more. By default `replay` reads the store's `log/jobs.jsonl` and its rolled files |
| `--from <day>` | With `replay`, the first day to replay, as `YYYY-MM-DD` |
| `--to <day>` | With `replay`, the last day to replay, as `YYYY-MM-DD` |
| `--host <name:slots>` | With `replay`, a host the scheduler may use; repeat it for more |
| `--json` | Print the document as JSON |
| `--help`, `-h` | Print the usage |
| `--version` | Print the version |

## Commands

### `fj <cmd>`

Queues the command in the heavy lane, or in the light lane with `--light`, and streams its output. stdout and stderr stay apart, and fleetjobs' own lines go to stderr. The return value is the command's exit code. Ctrl-C cancels the job and exits 130. A `TERM` or `HUP` to `fj` leaves the job running. If the same command is already queued or running in the same folder, `fj` follows that job and says so.

### `fj submit [--light] <cmd>`

Queues the command and prints its job id on stdout. It returns once the job has an owner.

### `fj wait <id>`

Streams the job's output from its start and returns its exit code. It fails with exit 1 for an unknown id, and when the job lost its supervisor.

### `fj cancel <id>`

Stops the job and waits for its record to be done.

### `fj status [--json]`

Lists the queued and running jobs and the ones that ended in the last 10 minutes, one per line: id, state or `exit <code>`, time in that state, lane, folder and command. While a job's time limit is active, it shows elapsed time against that limit, as `3m10s of 20m`. The limit includes setup on the host, such as dependency installation, but not file transfers or time spent waiting for a memory retry. With `--json` it prints `fleetjobs/status@1`, which holds the [job records](/reference/job).

### `fj night`

`list` prints each queued job, `show <id>` its state and the last 60 lines of its output, `accept <id>` and `reject <id>` decide it, and `run` runs the queued and accepted ones. See [the night queue](/guide/night).

### `fj replay`

Runs the scheduler over the job log as if queued jobs arrived again, and compares the simulated waits with the logged ones, for each lane and each day. Each job keeps the class, estimate and remote setting its record holds. The scheduler places jobs where they finish first, here or on the hosts you give with `--host`; a host's speed comes from the commands that passed both there and here, copy included. Dev and watch runs count only in the parsed totals. Jobs with no simulated placement or recorded queue deadline are reported as unplaced and excluded from simulated waits. With `--json` it prints `fleetjobs/replay@2`.

```sh
fj replay --host build-box:2 --from 2026-11-27
```

## Exit codes

`fj <cmd>` can pass through the exit code of `<cmd>`. Fleetjobs can also return the codes below. The command can return the same values; read fleetjobs' messages on stderr to tell them apart.

| Code | Meaning |
| --- | --- |
| `1` | The call failed, for example an unknown job id |
| `2` | The invocation is wrong, such as an unknown flag. The next line names the fix |
| `64` | `fleetjobs` refuses the command: `pnpm store prune` without `FLEETJOBS_MAINTENANCE` set |
| `74` | A job passed on a host, but the files it wrote did not come back intact |
| `75` | Nobody waited for the job, so it left the queue |
| `124` | The job passed its time limit |
| `127` | The command was not found |
| `130` | The job was cancelled |
| `137` | The job may have been killed for memory or forcibly stopped after a local timeout |
