---
title: Job record and store
description: Schema of fleetjobs/job@1 records, attempt exit codes and why values, and every file kept in the fleetjobs store.
navigation.order: 5
icon: i-lucide-file-json
---

`fj status --json` prints `{ "schema": "fleetjobs/status@1", "jobs": [...] }`, where every item is a `fleetjobs/job@1` record. All timestamps are epoch seconds with fractions.

```json
{
  "schema": "fleetjobs/job@1",
  "id": "b24d675b31",
  "key": "328e0fbe8915da5d",
  "cwd": "/home/me/app",
  "argv": ["sleep", "2"],
  "lane": "light",
  "class": "normal",
  "worktree": "/home/me/app",
  "max": 300,
  "remote": "auto",
  "state": "done",
  "submittedAt": 1796527499.567,
  "startedAt": 1796527499.708,
  "endedAt": 1796527501.714,
  "where": "local",
  "slot": "light-1",
  "exit": 0,
  "owner": { "pid": 3523172, "start": 7811252 },
  "attempts": [{ "where": "local", "exit": 0, "seconds": 2.006 }]
}
```

## Record fields

Only a job's supervisor writes its `job.json`. A record whose owner died frees its slot.

| Field | Type | Description |
| --- | --- | --- |
| `schema` | `"fleetjobs/job@1"` | Record schema version |
| `id` | `string` | Ten lowercase hex characters |
| `key` | `string` | First 16 hex characters of SHA-256 over `cwd` and `argv`; live jobs with the same key are followed |
| `cwd` | `string` | Working directory |
| `argv` | `string[]` | Command and arguments |
| `lane` | `"heavy" \| "light"` | Queue lane |
| `class` | `"short" \| "normal" \| "long" \| "confirm" \| "sample"` | Heavy commands with last runs >= 900 s (or no history and limit `0` or > 1200 s) are `long` (no order change); light jobs are only `short` or `normal`; `confirm` and `sample` are local reruns after a host run |
| `worktree` | `string` | Checkout path used for fair-share usage |
| `estimate` | `number?` | Median seconds of the last five runs of this command |
| `max` | `number` | Time limit in seconds (`0` for none) |
| `remote` | `"auto" \| "any" \| "never"` | Host placement setting |
| `env` | `Record<string, string>?` | Caller variables forwarded to a host |
| `secretEnv` | `string[]?` | Names (never values) of secret-looking caller variables that kept the job local |
| `blocking` | `boolean?` | `true` when started by a waiting `fj <cmd>` |
| `state` | `"queued" \| "running" \| "done"` | Current lifecycle state |
| `submittedAt` | `number` | When the job was submitted |
| `startedAt`, `endedAt` | `number?` | When the job took a slot and when it finished |
| `commandStartedAt` | `number?` | When the active command attempt started; absent during transfers and between attempts |
| `where` | `string?` | `"local"` or a host name |
| `slot` | `string?` | Local slot (`heavy-1`..`light-2`); absent for host runs and dev servers |
| `exit` | `number?` | Final exit code once done |
| `owner` | `{ pid, start }` | Supervisor PID and process start time in clock ticks since boot |
| `attempts` | `array` | Entries `{ where, exit, seconds, why? }`; `why` is `"environment"`, `"timeout"`, `"copy-back failed"`, `"copy failed"`, `"not started"`, `"cancelled"`, or `"oom"` |

## Host exit codes in `attempts`

Host attempts record internal codes before returning the job locally; any other exit code is the command's own.

| Exit | Meaning |
| --- | --- |
| `200` | Host busy (`<host> is busy: <reason>`) or all slots taken (`all <n> slots on <host> are busy`); did not start |
| `202` | Mirror missing (`no mirror at <path>`) or working directory absent (`no <folder> in the mirror`); did not start |
| `203` | Dependency install failed (prints last 15 lines of `.fleetjobs-install.log`; see [Troubleshooting](/reference/troubleshooting)); did not start |
| `208`, `255` | Copy to host failed (`208`) or SSH failed to connect (`255`); did not start |
| `206` | Output matched a mirror environment error (see [Troubleshooting](/reference/troubleshooting)); reruns locally ahead of the queue |
| `124` | Exceeded `FLEETJOBS_MAX` |
| `74` | Command passed, but copied-back files failed verification |

## The store

The store lives at `$FLEETJOBS_DIR` (default `~/.local/state/fleetjobs`).

| Path | Contents and retention |
| --- | --- |
| `jobs/<id>/` | `job.json`, `stdout`, and `stderr`. Non-live folders older than 1 day are deleted when a job finishes |
| `keys/<key>` | Live job ID for that `cwd` and `argv` |
| `queue.lock` | Lock guarding queue changes |
| `hosts/<name>.json` | Last host probe (valid 15 s, or 2 min while down) |
| `hosts/<name>.sync` | Seconds the last copy to that host took |
| `trust.json` | The [trust table](/guide/trust) |
| `night/<id>/` | [Night queue](/guide/night) `entry.json` (`id`, `cwd`, `argv`, `lane`, `env`, `at` as `YYYY-MM-DD HH:MM:SS`, `state`, and later `exit` or `why`) and `out`; deleted 14 days after last change during `fj night run` |
| `oom/<scope>` | Marker for a job killed by an external memory guard |
| `log/jobs.jsonl` | One final record per finished job (`fj status` reads ended jobs from the current file only). Rolled at 2 MB to `jobs.jsonl.<epoch>-<pid>`; rolled files older than 30 days are deleted on roll |
