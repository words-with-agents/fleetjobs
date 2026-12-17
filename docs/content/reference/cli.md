---
title: Commands
description: Every fleetjobs CLI command, flag, example output, error message, and exit code with what to do.
navigation.order: 1
icon: i-lucide-terminal
---

`fj` and `fleetjobs` run the same program. Flags apply only before the command's first word (`fj --light pnpm test --run` passes `--run` to `pnpm`). Any first word other than `submit`, `wait`, `cancel`, `status`, `night`, or `replay` starts `<cmd>`.

| Global flag | Effect |
| --- | --- |
| `--help`, `-h` | Print usage on stdout and exit `0`; `fj` with no arguments prints usage and exits `2` |
| `--version` | Print `package.json` version (`0.2.1`) only as the sole argument (`fj --version`); beside anything else it exits `2` |
| `--json` | Print JSON (`fleetjobs/status@1`, `fleetjobs/replay@2`, or `fleetjobs/result@1` for other commands); failures print `{ "schema", "status", "error" }` |

In agent format, failures print `fleetjobs <command>: failed. <message>` and `fix: <fix>` (default `fix: Run fleetjobs --help for the options.`).

## `fj <cmd>`

Queues `<cmd>`, streams stdout and stderr apart, and returns its exit code. Ctrl-C cancels only when this call started the job (`130`); `TERM` (`143`) or `HUP` leaves it running.

```sh
fj [--light] <cmd>
```

| Flag | Default | Effect |
| --- | --- | --- |
| `--light` | off | Queue in the `light` lane instead of `heavy` |

```sh
fj pnpm test
```

```text [stderr]
fleetjobs: started after 42s in queue, limit 20m
fleetjobs: done in 3m10s of 20m (16%)
```

## `fj submit`

Queues `<cmd>` and prints its 10-character hex ID on stdout once owned by its supervisor (under a second).

```sh
fj submit [--light] <cmd>
```

| Flag or error | Effect |
| --- | --- |
| `--light` | Queue in `light`; valid before or after `submit` |
| Missing command | Exit `2`: `fleetjobs submit needs a command.` |

```sh
fj submit --light sleep 2
```

```text [Output]
b24d675b31
```

## `fj wait`

Streams a job's output from its start and exits with its code.

```sh
fj wait <id>
```

| Error | Exit | Message |
| --- | --- | --- |
| Missing or extra ID | `2` | `fleetjobs wait takes one job id.` |
| Unknown ID | `1` | `No job <id>; fj status lists the jobs.` |
| Dead supervisor | `1` | `Job <id> lost its supervisor (pid <pid>) before it ended, so it has no exit code.` |

```sh
fj wait b24d675b31
echo $?
```

```text [Output]
0
```

## `fj cancel`

Sends `TERM` to the job's supervisor and returns once done. Already ended jobs exit `0`.

```sh
fj cancel <id>
```

| Error | Exit | Message |
| --- | --- | --- |
| Missing or extra ID | `2` | `fleetjobs cancel takes one job id.` |
| Unknown ID | `1` | `No job <id>.` |

```sh
fj cancel b24d675b31
```

## `fj status`

Lists queued, running, and recently ended jobs (last 10 minutes), oldest first, or `No jobs.` when empty. Each line shows ID, state (or `exit <code>`), time since submitted, started, or ended (whichever came last), lane, folder, and command. Running jobs with a limit show elapsed against limit (`3m10s of 20m`), covering host install but not transfers or retry waits.

```sh
fj status [--json]
```

| Flag | Default | Effect |
| --- | --- | --- |
| `--json` | off | Print `{ "schema": "fleetjobs/status@1", "jobs": [...] }` with [job records](/reference/job) |

```sh
fj status
```

```text [Output]
4c1f0a9e77  running   3m10s of 20m  heavy  /home/me/app  pnpm test
9d2b6e3a10  queued       42s  heavy  /home/me/app  pnpm build
b24d675b31  exit 0        5s  light  /home/me/app  sleep 2
```

## `fj night`

Manages the [night queue](/guide/night); defaults to `list` (`fleetjobs night: nothing queued` when empty).

```sh
fj night [list | accept <id> | reject <id> | show <id> | run]
```

| Error | Exit | Message |
| --- | --- | --- |
| Unknown subcommand | `2` | `usage: fleetjobs night [list \| accept <id> \| reject <id> \| show <id> \| run]` |
| Missing ID (`show`, `accept`, `reject`) | `2` | `fleetjobs night <action> takes a job id.` |
| Unknown night ID | `2` | `No night job <id>; fj night list shows them.` |

```sh
fj night list
```

```text [Output]
1217-143005-41822  queued     2026-12-17 14:30:05 /home/me/app: pnpm build
```

## `fj replay`

Replays the scheduler over job logs and compares simulated against logged waits per lane and day. Jobs keep their logged class, estimate, and remote setting; dev runs count only in parsed totals, and unplaced jobs count in `unplaced`.

```sh
fj replay [--log <file>] [--from <day>] [--to <day>] [--host <name:slots>] [--json]
```

| Flag or error | Default / Exit | Effect |
| --- | --- | --- |
| `--log <file>` | store `log/jobs.jsonl` and rolled files | Log file to read; repeatable |
| `--from <day>`, `--to <day>` | earliest / latest day | Replay bounds (`YYYY-MM-DD`, local time) |
| `--host <name:slots>` | none | Host available to replay (repeatable; speed derived from commands passing on host and locally, copy included) |
| `--json` | off | Print a `fleetjobs/replay@2` document |
| No log to read | `2` | `No logs to replay.` (`fix: Pass one with --log <file>.`) |
| Invalid `--host` | `2` | `--host takes name:slots, not "<value>".` |

```sh
fj replay --host build-box:2 --from 2026-11-27
```

```text [Output]
Replayed <n> queued jobs that ended <from> to <to>.
Parsed: <jobs> jobs, <n> exit 75, <s> s waited, <s> s ran, <n> unparsed lines.
Outside the queue: <n> jobs. Unplaced in replay: <n> heavy, <n> light.
heavy (<n> jobs): logged <total> s, p50 <s> s, p90 <s> s, max <s> s; simulated <total> s, p50 <s> s, p90 <s> s, max <s> s (+N%)
light (<n> jobs): logged <total> s, p50 <s> s, p90 <s> s, max <s> s; simulated <total> s, p50 <s> s, p90 <s> s, max <s> s
Slots held by something the log doesn't name (hours): <slot> <hours>.
<host>: <slots> slots, <speed> times this machine's speed with the copy.
Wait per day in seconds, logged / simulated:
<day> heavy <logged> / <simulated>, light <logged> / <simulated>
```

## Exit codes

`fj <cmd>` passes through `<cmd>`'s exit code. Read `fleetjobs:` lines on stderr to distinguish fleetjobs outcomes.

| Code | Meaning | What to do |
| --- | --- | --- |
| `0` | Command or `fj` call succeeded | Continue |
| `1` | A `fj` command failed, such as an unknown job ID or lost supervisor | Read the error message |
| `2` | Invalid invocation, unknown flag, bad `replay` flag, or any `fj night` error | Follow the `fix:` line |
| `64` | Refused: any command with `store` followed by `prune` (such as `pnpm store prune` or `npm store prune`) without `FLEETJOBS_MAINTENANCE` | Do not queue store pruning, or set `FLEETJOBS_MAINTENANCE` |
| `74` | Command exited `0` on a host, but written files failed copy-back or SHA-256 verification | Check stderr copy diagnostics and rerun |
| `75` | Nobody waited for a queued job within `FLEETJOBS_ABANDON`, so it left the queue (`nobody waited for this job in ...`) | Run the command again |
| `124` | Exceeded `FLEETJOBS_MAX` (prints `stopped after 20m00s because FLEETJOBS_MAX is 1200s.` locally or `stopped after 1200s ...` on a host) | Fix a hang or raise `FLEETJOBS_MAX` |
| `126` | Command exists locally but failed to start (spawn error other than not found) | Check file permissions and interpreter |
| `127` | Command not found (checked up front for local-only jobs) | Check the command name and `PATH` |
| `130` | Job cancelled (Ctrl-C on the starting `fj <cmd>`, or `fj cancel`) | None |
| `137` | Killed with `KILL`: OOM kill, external `KILL` (locally or on a host), or ignored `TERM` for 30 s after a local timeout | Read stderr; check the [night queue](/guide/night) only if `Queued for tonight as <id>` printed |
| `143` | Killed by another signal (locally or on a host), or the `fj` client received `TERM` while the job kept running | If the client stopped, reattach with `fj wait <id>` |
