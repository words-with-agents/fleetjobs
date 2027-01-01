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
  "id": "6a37ebd8c4",
  "key": "9712fb7a5c26e097",
  "argv": [
    "sleep",
    "2"
  ],
  "cwd": "/home/me/app",
  "lane": "light",
  "remote": "never",
  "env": { "VITEST_MAX_WORKERS": "3" },
  "class": "normal",
  "worktree": "/home/me/app",
  "max": 300,
  "state": "done",
  "submittedAt": 1797497902.853,
  "attempts": [
    {
      "where": "local",
      "exit": 0,
      "seconds": 2.014
    }
  ],
  "owner": {
    "pid": 2794252,
    "start": 104851581
  },
  "startedAt": 1797497902.913,
  "where": "local",
  "slot": "light-1",
  "endedAt": 1797497904.955,
  "exit": 0
}
```

## Record fields

Only a job's supervisor writes its `job.json`; a record whose owner died frees its slot once the command it left behind ends. That command is stopped when `fj` next looks at the queue after its time limit.

| Field | Type | Description |
| --- | --- | --- |
| `schema` | `"fleetjobs/job@1"` | Record version |
| `id` | `string` | Ten lowercase hex characters |
| `key` | `string` | First 16 hex chars of SHA-256 of `cwd`, `argv` and the variables the caller set, outside the [session variables](/reference/host-runs); live matches are followed |
| `cwd` | `string` | Working directory |
| `argv` | `string[]` | Command and arguments |
| `lane` | `"heavy"` \| `"light"` | Requested lane |
| `class` | `"short" \| "normal" \| "long" \| "confirm" \| "sample"` | Heavy runs >= 900 s (or no history and limit `0` or > 1200 s) are `long` (no order change); light is `short` or `normal`; `confirm`/`sample` are host reruns |
| `worktree` | `string` | Checkout path for fair-share usage |
| `repo` | `string?` | Git folder shared by the repository's worktrees; absent outside git |
| `estimate` | `number?` | Median seconds of last five runs here, or of the same command in the repository's other worktrees |
| `max` | `number` | Time limit in seconds (`0` none) |
| `remote` | `"auto" \| "any" \| "never"` | Host placement mode |
| `env` | `Record<string, string>?` | Caller variables forwarded to a host |
| `secretEnv` | `string[]?` | Names only of secret-looking variables that kept the job local |
| `blocking` | `boolean?` | `true` when started by waiting `fj <cmd>` |
| `state` | `"queued"` \| `"running"` \| `"done"` | Current state |
| `submittedAt` | `number` | Submission time |
| `requeuedAt` | `number?` | When the job went back to the queue after a run on a host; `fj status` counts its wait from here, the scheduler still from `submittedAt` |
| `startedAt`, `endedAt` | `number?` | When the job took a slot and ended |
| `commandStartedAt` | `number?` | When the active attempt started; absent during transfers and between attempts |
| `where` | `string?` | `"local"` or host name |
| `slot` | `string?` | Local slot (`heavy-1`..`light-2`); absent on hosts and dev servers |
| `exit` | `number?` | Final exit code when done |
| `owner` | `{ pid, start }` | Supervisor PID and start time in clock ticks since boot |
| `command` | `{ pid, start, scope? }?` | Local command process and its systemd scope when present |
| `attempts` | `array` | `{ where, exit, seconds, why? }`; `why` is `"environment"`, `"timeout"`, `"copy-back failed"`, `"copy failed"`, `"not started"`, `"cancelled"`, or `"oom"` |
| `waits` | `Record<string, number>?` | Seconds in the queue by reason, such as `heavy-1 frees first` or `the local slots are full`; detail in brackets is left out. Absent when the job never waited |

In `attempts`, `200` to `205` with `why: "not started"` (host's `fleetjobs:` line says why) and `208` (only with `why: "copy failed"`, first copy failed) mean the job never started. Any other code with `why: "not started"` means the host gave no result, for example because `ssh` failed (`255`), Node is missing there (`127`) or its disk is full, and the job goes back to the queue here. If the connection drops after the host records the job's exit code, `fj` tries once to retrieve it and copies back the files as usual. If the host is still unreachable, the job can run again here. `206` means the job failed for something the mirror or the host lacks ([Trust](/guide/trust)). Any other code except `74`, `124`, and `130` (cancelled) is the command's own.

## The store

The store lives at `$FLEETJOBS_DIR` (default `~/.local/state/fleetjobs`).

| Path | Contents and retention |
| --- | --- |
| `jobs/<id>/` | `job.json`, `stdout`, `stderr`; non-live folders older than 1 day are deleted when a job finishes |
| `hosts/<name>.json` | Last host probe |
| `trust.json` | The [trust table](/guide/trust) |
| `night/<id>/` | [Night queue](/guide/night) `entry.json` and `out`; deleted 14 days after last change on `fj night run` |
| `queue.lock`, `queue.lock.<pid>.<hex>` | The store lock and the file of each process that waits for it; a file whose process was killed is deleted when a job finishes, once the file is at least a minute old |
| `log/jobs.jsonl` | Finished jobs; rolls at 2 MB to `jobs.jsonl.<epoch>-<pid>`, deleted after 30 days on roll |
