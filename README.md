<h1><img src=".github/assets/logo.svg" alt="" height="28"> fleetjobs</h1>

<!-- automd:comark-badges packages=fleetjobs -->

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=fleetjobs&label=fleetjobs&icon=npm)](https://www.npmjs.com/package/fleetjobs)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=fleetjobs&period=month&icon=npm)](https://www.npmjs.com/package/fleetjobs)
[![CI](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=words-with-agents%2Ffleetjobs&workflow=pkg-pr-new.yml&icon=github)](https://github.com/words-with-agents/fleetjobs/actions/workflows/pkg-pr-new.yml)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

<!-- /automd -->

[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=fleetjobs.loadsheet.dev)](https://fleetjobs.loadsheet.dev)

Runs your agents' builds and tests on whichever machine finishes them first. Many agents on one machine start heavy commands at once, and all slow down. fleetjobs queues each command, runs it where there is room, and gives the agent the exit code.

[Docs](https://fleetjobs.loadsheet.dev) · [Installation](https://fleetjobs.loadsheet.dev/guide/installation) · [How jobs are placed](https://fleetjobs.loadsheet.dev/guide/placement) · [Remote hosts](https://fleetjobs.loadsheet.dev/guide/hosts) · [For agents](https://fleetjobs.loadsheet.dev/guide/agents)

## Install

```sh
npm install -g fleetjobs
```

Node.js 22.20 or later, on Linux. The package installs `heavy` and `fleetjobs`, the same program.

## Use

```sh
heavy pnpm test
```

`heavy <cmd>` queues the command, streams its output and returns its exit code. A job outlives the `heavy` that started it: Ctrl-C cancels it, but a killed `heavy` leaves it running.

| Command                                         | What it does                                        |
| ----------------------------------------------- | --------------------------------------------------- |
| `heavy [--light] <cmd>`                         | Run a command and wait. `--light` is for quick ones |
| `heavy submit [--light] <cmd>`                  | Queue a command and print its job id                |
| `heavy wait <id>`                               | Wait for a job and return its exit code             |
| `heavy status [--json]`                         | List queued, running and recent jobs                |
| `heavy cancel <id>`                             | Stop a job                                          |
| `heavy night [list\|accept\|reject\|show\|run]` | Handle jobs queued for the night                    |
| `heavy replay`                                  | Run the scheduler over a log of past jobs           |

A program can do the same:

```ts
import { submit, wait } from "fleetjobs";

const id = await submit(["pnpm", "test"]);
const exit = await wait(id);
```

## Config

`~/.config/fleetjobs/config.json`, read again on every tick:

```json
{
  "local": { "heavy": 2, "idle": 1, "light": 1, "lightExtra": 1 },
  "hosts": [{ "name": "servarica", "address": "me@build-box", "slots": 2, "speed": 0.5 }],
  "never": ["quiverdk/*"]
}
```

`local` sets the slots on this machine, `hosts` the machines a job may move to, and `never` the repositories whose jobs always stay.

## Environment

| Variable            | Effect                                                     |
| ------------------- | ---------------------------------------------------------- |
| `HEAVY_MAX`         | Seconds a job may run: 1200, light 300, `0` for no limit   |
| `HEAVY_LOCAL=1`     | Keep the job on this machine                               |
| `HEAVY_REMOTE=1`    | Let any command, not only builds and tests, leave          |
| `HEAVY_DIR`         | The store, `~/.local/state/fleetjobs` by default           |
| `HEAVY_SLICE`       | The systemd slice for job scopes                           |
| `HEAVY_OOM_WAIT`    | Seconds to wait for memory before the retry, 180           |
| `HEAVY_NO_SCOPE`    | Run jobs without a systemd scope                           |
| `HEAVY_MAINTENANCE` | Lets `pnpm store prune` run; else `heavy` refuses, exit 64 |
| `HEAVY_NIGHT_RUN`   | Set on the night run, so a killed job is not queued again  |

## Remote hosts

A heavy build, test, typecheck or lint job may run on a host from `hosts` when the scheduler finds that it finishes there first. fleetjobs copies the checkout with rsync, runs the job under `bwrap` over ssh with your variables, and copies back the files it wrote, each checked by checksum. A job with a `.env` file, a `.npmrc` token, a secret-looking variable or a path outside the checkout stays here.

A failure on a host stands, unless its output shows what the copy lacked or the same command has disagreed with this machine before. Then it also runs here. A trust table tracks this and spot-checks 2% of passes.

## For agents

Run every build and test through `heavy <cmd>`. The skill in [`skills/fleetjobs/SKILL.md`](skills/fleetjobs/SKILL.md) says when and how, and the [For agents page](https://fleetjobs.loadsheet.dev/guide/agents) has a prompt to paste into `AGENTS.md`.

## License

MIT
