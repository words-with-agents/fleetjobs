---
title: Trust
description: When a remote host result stands, when fleetjobs reruns it locally, what disagreements cost, and how to reset trust.json.
navigation.order: 7
icon: i-lucide-shield-check
---

A host can fail because its mirror lacks a tool or file, or pass what fails here. `trust.json` reruns only suspect failures and a sample of passes.

## When a host result reruns

| Host result | Action |
| --- | --- |
| Fails with an environment error (exit `206`: output matches `not a git repository` or `/tmp/claude-<number>/`) | Prints `fleetjobs: the job needs git metadata or local /tmp files that the mirror lacks; running it locally instead` and reruns locally as `confirm` (ahead of queue) |
| Fails and this command disagreed before | Reruns locally as class `confirm` (ahead of the queue) |
| Fails for any other reason | Host exit code stands |
| Passes | Stands; about 2% rerun locally as class `sample` while this machine is idle |

Only `confirm` jumps ahead of the queue; `sample` waits in normal order. After any rerun, the local exit code stands.

A disagreement happens when host and local pass/fail outcomes differ, adding `1` to `disagreements` and keeping that command local for 24 hours.

## The trust table

`trust.json` in the [store](/reference/job#the-store) maps `<40-character root commit> <first three command words>` to an entry (`pnpm test run src/a.test.ts` and `pnpm test run src/b.test.ts` share one key).

```json [~/.local/state/fleetjobs/trust.json]
{
  "3f2a9c18e4b702d51a904c8f6e1b2d7a3c9e041f pnpm test run": {
    "remotePass": 41,
    "remoteFail": 2,
    "disagreements": 1,
    "localOnlyUntil": 1796600000
  }
}
```

`remotePass` and `remoteFail` count host outcomes. `localOnlyUntil` is epoch seconds, absent until a disagreement. Delete a key or `trust.json` to reset; a missing file reads as empty.

## Related

- [Placement](/guide/placement), how `confirm` and `sample` reruns are scheduled.
- [Runs on a host](/reference/host-runs), leave rules, copy exclusions, forwarded variables, and host busy thresholds.
