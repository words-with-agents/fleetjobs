---
title: Trust
description: When a remote host result stands, when fleetjobs reruns it locally, what disagreements cost, and how to reset trust.json.
navigation.order: 7
icon: i-lucide-shield-check
---

A host can fail a command because its mirror lacks a tool or file, or pass one that fails locally. The trust table in `trust.json` reruns only suspect failures and a small sample of passes.

## When a host result reruns

| Host result | Action |
| --- | --- |
| Fails and output shows an environment error | Reruns locally as class `confirm` (ahead of the queue) |
| Fails and this command disagreed before | Reruns locally as class `confirm` (ahead of the queue) |
| Fails for any other reason | Host exit code stands |
| Passes | Stands; about 2% rerun locally as class `sample` while this machine is idle |

Only a `confirm` rerun jumps ahead of the queue. A `sample` rerun waits in its normal queue order. After any rerun, the local exit code becomes the job's result.

A disagreement happens when the host and local runs differ in pass or fail. Each disagreement adds `1` to `disagreements` and keeps that command local for 24 hours.

## The trust table

The file `trust.json` in the [store](/reference/job#the-store) maps `<40-character root commit> <first three command words>` to an entry. For example, `pnpm test run src/a.test.ts` and `pnpm test run src/b.test.ts` share one key.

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

The `remotePass` and `remoteFail` fields count host outcomes. The `localOnlyUntil` field is an epoch timestamp in seconds, absent until the first disagreement. Delete a key or remove `trust.json` to reset trust; a missing file reads as empty.

## Related

- [Placement](/guide/placement), how `confirm` and `sample` reruns are scheduled.
- [Runs on a host](/reference/host-runs), environment errors and host execution details.
