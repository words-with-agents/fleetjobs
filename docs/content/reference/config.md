---
title: Config file
description: Path, reload rules, error handling, and every field of ~/.config/fleetjobs/config.json for local slots, hosts, and never patterns.
navigation.order: 2
icon: i-lucide-settings
---

Config lives at `~/.config/fleetjobs/config.json` (override: [`FLEETJOBS_CONFIG`](/reference/environment)); the file and all fields are optional. Waiting jobs reread it every 0.5 s tick without a restart. Parse errors keep the last good copy (or defaults) and warn once per distinct error: `<file> does not parse (<reason>); using its last good copy.` or `…; using the defaults.`

```json [~/.config/fleetjobs/config.json]
{
  "local": { "heavy": 2, "idle": 1, "light": 1, "lightExtra": 1 },
  "hosts": [{ "name": "build-box", "address": "me@build-box", "slots": 2, "speed": 0.5 }],
  "never": ["acme/*"]
}
```

## `local`

Lowers the five slots (`heavy-1`..`light-2`); see [Placement](/guide/placement#lanes-and-slots). Values above defaults open nothing; non-numbers are ignored.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `heavy` | `number` | `2` | Always-open heavy slots (`heavy-1`, `heavy-2`); setting `0` alone still allows one heavy job while idle |
| `idle` | `number` | `1` | Extra heavy slot while idle (`heavy-3`); set to `0` alongside `heavy` to close local heavy slots |
| `light` | `number` | `1` | Always-open light slot (`light-1`); setting `0` alone still allows one light job while CPU pressure is low, and `short` heavy jobs can borrow `light-1` when free and no light job waits |
| `lightExtra` | `number` | `1` | Extra light slot while CPU pressure is low (`light-2`); set to `0` alongside `light` to close local light slots |

> [!NOTE]
> With `heavy` and `idle` at `0`, local-only jobs wait with `the local slots are full` until the caller stops (or until abandoned if unwatched).

## `hosts`

Machines that take overflow jobs; see [Add a host](/guide/hosts). Missing string `name` or `address` fails with `<file>: every host needs a "name" and an "address".`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | required | Host name in `fj status --json` (`where`), job records, and `fj replay --host` |
| `address` | `string` | required | Destination passed to `ssh`, such as `me@build-box` |
| `slots` | `number` | `1` | Concurrent jobs the host runs |
| `speed` | `number` | `1` | Relative speed (`0.5` is half as fast as this machine) |

## `never`

`string[]` (default `[]`) of `owner/repo` patterns (`*` matches non-`/`). Matching `origin` remotes stay here.
