<h1><img src=".github/assets/logo.svg" alt="" height="28"> fleetjobs</h1>

<!-- automd:comark-badges packages=fleetjobs -->

[![npm version](https://comark-ui.onmax.me/badge.svg?source=npm-version&package=fleetjobs&label=fleetjobs&icon=npm)](https://www.npmjs.com/package/fleetjobs)
[![npm downloads](https://comark-ui.onmax.me/badge.svg?source=npm-downloads&package=fleetjobs&period=month&icon=npm)](https://www.npmjs.com/package/fleetjobs)
[![CI](https://comark-ui.onmax.me/badge.svg?source=github-actions&repository=words-with-agents%2Ffleetjobs&workflow=pkg-pr-new.yml&icon=github)](https://github.com/words-with-agents/fleetjobs/actions/workflows/pkg-pr-new.yml)
[![license: MIT](https://comark-ui.onmax.me/badge.svg?label=license&value=MIT)](./LICENSE)

<!-- /automd -->

[![docs](https://comark-ui.onmax.me/badge.svg?label=docs&value=fleetjobs.wordswithagents.com)](https://fleetjobs.wordswithagents.com)

Runs your agents' builds and tests on whichever machine finishes them first. Many agents on one machine start heavy commands at once, and all slow down. fleetjobs queues each command, runs it where there is room, and gives the agent the exit code.

[Docs](https://fleetjobs.wordswithagents.com) · [Quick start](https://fleetjobs.wordswithagents.com/guide/installation) · [Placement](https://fleetjobs.wordswithagents.com/guide/placement) · [Add a host](https://fleetjobs.wordswithagents.com/guide/hosts) · [Set up your agents](https://fleetjobs.wordswithagents.com/guide/agents)

## Install

```sh
npm install -g fleetjobs
```

Node.js 22.20 or later, on Linux. The package installs `fleetjobs` and `fj`, the same program.

## Use

```sh
fj pnpm test
```

`fj <cmd>` queues the command, streams its output and returns its exit code. A job outlives the `fj` that started it: Ctrl-C cancels it, but a killed `fj` leaves it running.

| Command                                      | What it does                                        |
| -------------------------------------------- | --------------------------------------------------- |
| `fj [--light] <cmd>`                         | Run a command and wait. `--light` is for quick ones |
| `fj submit [--light] <cmd>`                  | Queue a command and print its job id                |
| `fj wait <id>`                               | Wait for a job and return its exit code             |
| `fj status [--json]`                         | List queued, running and recent jobs                |
| `fj cancel <id>`                             | Stop a job                                          |
| `fj night [list\|accept\|reject\|show\|run]` | Handle jobs queued for the night                    |
| `fj replay`                                  | Run the scheduler over the job log                  |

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
  "never": ["acme/*"]
}
```

`local` sets the slots on this machine, `hosts` the machines a job may move to, and `never` the repositories whose jobs always stay.

## Environment

| Variable                | Effect                                                         |
| ----------------------- | -------------------------------------------------------------- |
| `FLEETJOBS_MAX`         | Seconds a job may run: 1200, light 300, `0` for no limit       |
| `FLEETJOBS_LOCAL=1`     | Keep the job on this machine                                   |
| `FLEETJOBS_REMOTE=1`    | Let any command, not only builds and tests, leave              |
| `FLEETJOBS_DIR`         | The store, `~/.local/state/fleetjobs` by default               |
| `FLEETJOBS_SLICE`       | The systemd slice for job scopes                               |
| `FLEETJOBS_OOM_WAIT`    | Seconds to wait for memory before the retry, 180               |
| `FLEETJOBS_NO_SCOPE`    | Run jobs without a systemd scope                               |
| `FLEETJOBS_MAINTENANCE` | Lets `pnpm store prune` run; else `fleetjobs` refuses, exit 64 |
| `FLEETJOBS_NIGHT_RUN`   | Set on the night run, so a killed job is not queued again      |

## Remote hosts

A heavy build, test, typecheck or lint job may run on a host from `hosts` when the scheduler finds that it finishes there first. fleetjobs copies the checkout with rsync, runs the job under `bwrap` over ssh with your variables, and copies back the files it wrote, each checked by checksum. A job with a `.env` file, a `.npmrc` token, a secret-looking variable or a path outside the checkout stays here.

A failure on a host stands, unless its output shows what the copy lacked or the same command has disagreed with this machine before. Then it also runs here. A trust table tracks this and spot-checks 2% of passes.

## For agents

Run every build and test through `fj <cmd>`. The skill in [`skills/fleetjobs/SKILL.md`](skills/fleetjobs/SKILL.md) says when and how, and the [Set up your agents page](https://fleetjobs.wordswithagents.com/guide/agents) has a prompt to paste into `AGENTS.md`.

## License

MIT
