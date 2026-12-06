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
| `heavy night` | Manage the night queue |
| `heavy replay` | Run the scheduler over a log of past jobs |

| Flag | What it does |
| --- | --- |
| `--light` | Use the light lane |
| `--log <file>` | With `replay`, a log to read; repeat it for more. By default `replay` reads `~/.cache/heavy.log*`, `~/.cache/heavy-remote.log` and the store's `log/jobs.jsonl` |
| `--policy <name>` | With `replay`, `bash` (the default) or `default` |
| `--from <day>` | With `replay`, the first day to replay, as `YYYY-MM-DD` |
| `--to <day>` | With `replay`, the last day to replay, as `YYYY-MM-DD` |
| `--host <name:slots>` | With `replay`, a host the `default` policy may use; repeat it for more |
| `--json` | Print the document as JSON |
| `--version` | Print the version |

## Exit codes

A command run through `heavy <cmd>` returns the exit code of `<cmd>`. A usage error, such as an unknown flag, returns a non-zero code and names the fix on the next line. Run `heavy --help` for the same list as this page.
