---
title: Config file
description: Path, reload rules, error handling, and every field of ~/.config/fleetjobs/config.json for local slots, hosts, and never patterns.
navigation.order: 2
icon: i-lucide-settings
---

The config file lives at `~/.config/fleetjobs/config.json` (override with [`FLEETJOBS_CONFIG`](/reference/environment)). The file and every field are optional. Waiting jobs reread it every 0.5-second scheduler tick, so edits apply without a restart. Parse errors keep the last good copy (or defaults) and print one warning per distinct error.

```json [~/.config/fleetjobs/config.json]
{
  "local": { "heavy": 2, "idle": 1, "light": 1, "lightExtra": 1 },
  "hosts": [{ "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }],
  "never": ["acme/*"]
}
```

## `local`

Lowers the five fixed slots (`heavy-1`..`light-2`); see [Placement](/guide/placement#lanes-and-slots). Values above defaults open nothing, and non-numbers are ignored.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `heavy` | `number` | `2` | Always-open heavy slots (`heavy-1`, `heavy-2`); setting `0` alone still allows `heavy-3` while idle |
| `idle` | `number` | `1` | Extra heavy slot while idle (`heavy-3`); set to `0` alongside `heavy` to close local heavy slots |
| `light` | `number` | `1` | Always-open light slot (`light-1`); `short` heavy jobs can still borrow it when free and no light job waits |
| `lightExtra` | `number` | `1` | Extra light slot while CPU pressure is low (`light-2`) |

> [!NOTE]
> Even with `heavy` and `idle` both `0`, jobs that cannot leave wait with `the local slots are full` until abandoned.

## `hosts`

Machines that take overflow jobs; see [Add a host](/guide/hosts). Missing string `name` or `address` fails with `<file>: every host needs a "name" and an "address".`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Host name in `fj status --json` (`where`), job records, and `fj replay --host` |
| `address` | `string` | required | Destination passed to `ssh`, such as `me@build-box` |
| `slots` | `number` | `1` | Concurrent jobs the host runs |
| `speed` | `number` | `1` | Relative speed (`0.5` is half as fast as this machine) |

## `never`

A `string[]` (default `[]`) of `owner/repo` patterns where `*` matches any characters without `/`. Matching `origin` remotes stay on this machine.
