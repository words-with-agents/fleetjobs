---
title: Commands
description: Every fleetjobs CLI command, flag, example output, error message, and exit code with what to do.
navigation.order: 1
icon: i-lucide-terminal
---

`fj` and `fleetjobs` run the same program. Flags apply before `<cmd>`'s first word (`fj --light pnpm test --run` passes `--run` to `pnpm`); subcommands take flags after their name. Any other first word starts `<cmd>`.

| Global flag | Effect |
| --- | --- |
| `--help`, `-h` | Print usage on stdout and exit `0`; `fj` with no arguments prints usage and exits `2` |
| `--version` | Print the `package.json` version only as the sole argument (`fj --version`); beside anything else it exits `2` |
| `--json` | Print `fleetjobs/status@1` for `status` and `fleetjobs/replay@2` for `replay`; `submit` still prints a bare ID, `night list` prints `{}`, and failed calls print `{ "schema", "status", "error" }` (with `fleetjobs/result@1` for other commands, on stderr for `run`, `submit`, `wait`, and `cancel`) |
| `--format <fmt>` | Force `text` (terminal/pipe default), `agent` (coding-agent default, e.g. `CLAUDECODE=1`), `json`, or `jsonl` (overrides [`FLEETJOBS_FORMAT`](/reference/environment)) |

`status`, `night`, and `replay` start with a summary line (`✔ no problems …` in text format, `fleetjobs <command>: ok. …` in agent format). Failures print `✖ <message>` in text or `fleetjobs <command>: failed. <message>` in agent, adding `fix:` (default `Run fleetjobs --help for the options.`) on exit `2` only. Scripts should read `fj status --json`.

## `fj <cmd>`

Queues `<cmd>`, separates stdout and stderr, and returns its exit code. Ctrl-C cancels the starting call (`130`); `TERM` (`143`) or `HUP` leaves it running.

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

Queues `<cmd>` and prints its 10-character hex ID on stdout once owned (under 1 s).

```sh
fj submit [--light] <cmd>
```

| Flag | Default | Effect |
| --- | --- | --- |
| `--light` | off | Queue in `light`; valid before or after `submit` |

```sh
fj submit --light sleep 2
```

```text [Output]
4af365f5cd
```

## `fj wait`

Streams output from start and exits with the job's code.

```sh
fj wait <id>
```

| Error | Exit | Message |
| --- | --- | --- |
| Unknown ID | `1` | `No job <id>; fj status lists the jobs.` |
| Dead supervisor | `1` | `Job <id> lost its supervisor (pid <pid>) before it ended, so it has no exit code.` |

## `fj cancel`

Sends `TERM` to the supervisor and returns once done; ended jobs exit `0`.

```sh
fj cancel <id>
```

| Error | Exit | Message |
| --- | --- | --- |
| Unknown ID | `1` | `No job <id>.` |

## `fj status`

Lists queued, running, and recent jobs (10 minutes), oldest first, or `No jobs.`. Columns: ID, state (`exit <code>`), time since submitted, started, or ended, lane, folder, command. Running limited jobs show elapsed against limit (`3m10s of 20m`). That timer covers host dependency installs, not transfers or memory-retry waits.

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
✔ no problems 1 live, 1 done in the last 10 minutes

b618ababb5  exit 3        0s  heavy  /home/me/app  sh -c echo out; echo err >&2; exit 3
4af365f5cd  running   0s of 5m  light  /home/me/app  sleep 2
```

## `fj night`

Manages the [night queue](/guide/night); defaults to `list` (`fleetjobs night: nothing queued` when empty). Every error exits `2`.

```sh
fj night [list | accept <id> | reject <id> | show <id> | run]
```

| Error | Exit | Message |
| --- | --- | --- |
| Unknown night ID | `2` | `No night job <id>; fj night list shows them.` |

## `fj replay`

Replays the scheduler over logs, comparing simulated and logged waits by lane and day. Jobs keep logged class, estimate, and remote setting; dev runs count in parsed totals only, and unplaced jobs are left out of simulated waits and counted in `unplaced`.

```sh
fj replay [--log <file>] [--from <day>] [--to <day>] [--host <name:slots>] [--json]
```

| Flag | Default | Effect |
| --- | --- | --- |
| `--log <file>` | store `log/jobs.jsonl` and rolled files | Log file to read; repeatable |
| `--from <day>`, `--to <day>` | earliest / latest day | Replay bounds (`YYYY-MM-DD`, local time) |
| `--host <name:slots>` | none | Host available to replay (repeatable; speed derived from commands passing on host and locally, copy included) |
| `--json` | off | Print a `fleetjobs/replay@2` document |

```sh
fj replay --host build-box:2
```

```text [Output]
✔ no problems in 2 jobs

Replayed 2 queued jobs that ended 2026-12-17 to 2026-12-17.
Parsed: 2 jobs, 0 exit 75, 0 s waited, 2 s ran, 0 unparsed lines.
Outside the queue: 0 jobs. Unplaced in replay: 1 heavy, 0 light.
heavy (1 jobs): logged 0 s, p50 0 s, p90 0 s, max 0 s; simulated 0 s, p50 0 s, p90 0 s, max 0 s
light (1 jobs): logged 0 s, p50 0 s, p90 0 s, max 0 s; simulated 0 s, p50 0 s, p90 0 s, max 0 s
Slots held by something the log doesn't name (hours): heavy-1 0, heavy-2 0, heavy-3 0, light-1 0, light-2 0.
build-box: 2 slots, 1 times this machine's speed with the copy.
Wait per day in seconds, logged / simulated:
2026-12-17 heavy 0 / 0, light 0 / 0
```

## Exit codes

`fj <cmd>` returns `<cmd>`'s exit code; read `fleetjobs:` stderr lines for fleetjobs outcomes.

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
