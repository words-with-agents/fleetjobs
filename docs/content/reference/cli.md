---
title: Commands
description: Every fleetjobs CLI command, flag, example output, error message, and exit code with what to do.
navigation.order: 1
icon: i-lucide-terminal
---

`fj` and `fleetjobs` are identical. Put `fj` flags first. In `fj --format text pnpm test --json`, only `pnpm` gets `--json`. Except for `submit`, `wait`, `cancel`, `status`, `night`, and `replay`, `fj` runs the command as a job.

| Global flag | Effect |
| --- | --- |
| `--help`, `-h` | Print usage and exit `0`; bare `fj` prints usage and exits `2` |
| `--version` | Print version and exit `0` among `fj` flags (even `--format agent`); after a command it passes through (`fj node --version`) |
| `--json` | Print `fleetjobs/status@1` (`status`), `fleetjobs/replay@2` (`replay`), bare ID (`submit`), or `{}` (`night`) |
| `--format <fmt>` | Force `text`, `agent` (coding-agent default), `json`, or `jsonl` ([`FLEETJOBS_FORMAT`](/reference/environment)) |

`status`, `night`, and `replay` start with a summary line (`✔ …` in text, `fleetjobs <cmd>: ok. …` in agent). Failures print `✖` or `fleetjobs <cmd>: failed.` (`fix:` on exit `2` only). Exit `1`, `2`, `64`, and `127` `--json` failures print `{ "schema", "status", "error" }` (`schema` is `fleetjobs/result@1` except for `status` and `replay`; stderr for `run`, `submit`, and `wait`, stdout for all other commands).

## `fj <cmd>`

Queues `<cmd>` (`--light` for `light`), separates stdout and stderr, and returns its exit code. Ctrl-C cancels a job this call started (`130`). `TERM` (`143`) or `HUP` ends `fj` and leaves the job running.

```sh
fj [--light] <cmd>
```

```sh
fj pnpm test
```

```text [stderr]
fleetjobs: started after 42s in queue, limit 20m
fleetjobs: done in 3m10s of 20m (16%)
```

## `fj submit`

Queues `<cmd>` (`--light` before or after `submit`) and prints its 10-character hex ID once its supervisor has taken it (under 1 s).

```sh
fj submit [--light] <cmd>
```

```sh
fj submit --light sleep 2
```

```text [Output]
4af365f5cd
```

The job stays in the queue until it runs, with or without `fj wait <id>`; one that no slot takes in a day leaves with exit `75`. A plain `fj <cmd>` whose shell gave up leaves after 10 minutes ([`FLEETJOBS_ABANDON`](/reference/environment)). A job that already runs is never dropped.

## `fj wait`

Streams output from start and exits with the job's code.

```sh
fj wait <id>
```

| Error | Exit | Message |
| --- | --- | --- |
| Unknown ID | `1` | `No job <id>; fj status lists the jobs.` |
| Dead supervisor, once the command it left behind ended | `1` | `Job <id> lost its supervisor (pid <pid>) before it saved a result, so it has no exit code.` |

## `fj cancel`

Sends `INT` to the supervisor and returns once done; ended jobs exit `0`. A local job gets `TERM` in every process of its systemd scope, also those that left its process group (`timeout`, `setsid`, a browser), then `KILL` 30 s later. `fj cancel` returns when none is left, or 60 s after `TERM`. If the supervisor was killed, `fj cancel` stops the command it left behind and says so.

```sh
fj cancel <id>
```

| Error | Exit | Message |
| --- | --- | --- |
| Unknown ID | `1` | `No job <id>. Run fj status to list jobs.` |

## `fj status`

Lists [jobs](/reference/job) oldest first or prints `No jobs.` Agent output puts the queued and running jobs of the checkout you call from first, then the other live jobs, then recent completions (10 min), unless you pass `--full`. A long queue does not fit an agent report: its last line counts the hidden rows, and `--full` or `--json` shows them all. Each row shows ID, state (`exit <code>`), time in state (elapsed/limit while running), lane, folder and command. The limit includes host installs but excludes transfers and memory retry waits.

```sh
fj status [--json]
```

When the oldest queued job of a lane has waited 15 minutes or more, the summary counts a warning in place of `no problems`. Text output prints it: `The heavy lane is slow: <n> queued, the oldest for <time>, and <n> running. …`, with the advice to give the shell that much time or use `fj submit` and `fj wait`. Agent output leaves a warning's text out, so its first line ends with `; slow: heavy has <n> queued, the oldest for <time>`. A job back from a host counts from its return to the queue.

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
| ID given to `list` or `run` | `2` | `fleetjobs night <command> takes no job id.` |
| Missing or extra ID with `accept`, `reject`, or `show` | `2` | `fleetjobs night <command> takes one job id.` |
| Unknown night ID | `2` | `No night job <id>; fj night list shows them.` |

## `fj replay`

Simulates the scheduler over logs, comparing logged and simulated waits by lane and day. Jobs keep logged class, estimate, and remote setting; dev runs count in parsed totals only, and unplaced jobs skip simulated waits and count in `unplaced`.

```sh
fj replay [--log <file>] [--from <day>] [--to <day>] [--host <name:slots>] [--json]
```

| Flag | Default | Effect |
| --- | --- | --- |
| `--log <file>` | current and rolled job logs | Log file to read; repeatable |
| `--from <day>`, `--to <day>` | earliest / latest | Day bounds (`YYYY-MM-DD`, local time) |
| `--host <name:slots>` | none | Repeat for each host. The last slot count for each name wins. Speed comes from commands that passed on the host and locally, including copy time. |
| `--json` | off | Print `fleetjobs/replay@2` |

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
| `0` | Command or `fj` call succeeded | |
| `1` | `fj` command failed | If the supervisor died, confirm the command stopped, then run it again |
| `2` | Bad usage, unknown flag, or any `fj night` error | Follow the `fix:` line |
| `64` | Refused `store prune` command without `FLEETJOBS_MAINTENANCE` | Skip pruning, or set `FLEETJOBS_MAINTENANCE` |
| `74` | Command exited `0` on a host, but copy-back or SHA-256 check failed twice | Check stderr and rerun |
| `75` | Nobody waited for the queued job for `FLEETJOBS_ABANDON`, or a day after `fj submit` | Run it again |
| `124` | Exceeded `FLEETJOBS_MAX` | Fix a hang, or raise `FLEETJOBS_MAX` when stderr says `This machine showed pressure lately` |
| `126` | Command exists locally but failed to spawn | Check permissions and interpreter |
| `127` | Command not found | Check command name and `PATH` |
| `130` | Job cancelled, or its supervisor got `TERM` because the session that started it ended (stderr says `was stopped from outside`) | Run it again if stopped from outside |
| `137` | Killed by `KILL`: OOM, external `KILL`, or ignored `TERM` 30 s after local timeout | Read stderr; check [night queue](/guide/night) only if `Queued for tonight` printed |
| `141` | The reader of `fj`'s output closed the pipe early, as `head` does | Nothing: a job that was running keeps running |
| `128` + n | Command killed by signal n, such as `139` for a crash (`SEGV`) | Read stderr |
| `143` | Killed by `TERM`, or `fj` client got `TERM` while job kept running | Reattach with `fj wait <id>` if client stopped |
