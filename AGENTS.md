# fleetjobs

fleetjobs runs coding agents' builds and tests on whichever machine finishes them first. It ships a library and the `heavy` and `fleetjobs` bins. So far the repository holds the shared types (`src/schema.ts`), `schedule()` with the `bash` and `default` policies (`src/policy.ts`), the log parsers (`src/log.ts`) and the replay over past logs (`src/replay.ts`), all exported from the `./schedule` entry (`src/schedule.ts`), detached local jobs (`src/store.ts`, `src/supervisor.ts`, `src/jobs.ts`) behind `submit`, `wait`, `status` and `cancel` (`src/index.ts`), the local machine rules (`src/local.ts`: pressure and memory gates, slot counts from the config file, one systemd scope per job, `HEAVY_MAX`, the retry after an out-of-memory kill), the night queue (`src/night.ts`), jobs on other machines (`src/remote.ts`: which jobs may leave, host probes, one run on a host; `src/transport.ts`: ssh and rsync, or a folder for tests; `src/host.ts`: the host side), and the CLI (`src/cli.ts`, `src/main.ts`). The docs site (fleetjobs.loadsheet.dev) lives in `docs/`.

## Rules

- The repository is private, so `release.yaml` publishes without `--provenance` and `publishConfig` has no `provenance`. Restore both when the repository goes public.
- Exported names and signatures stay stable; a change to one is a breaking change.
- `schedule()` is pure: it reads a `QueueState` and touches no clock, disk or network.
- Only a job's owner (its supervisor) writes its `job.json`.

## Easy to break

- The public API is the entries in `vite.config.ts` (`pack.entry`). A new subpath needs an entry there, an `exports` entry in `package.json`, and an entry in `knip.jsonc`.
- `src/supervisor.ts` runs as its own process, started by path from `src/jobs.ts` (`supervisor.ts` under the tests, `supervisor.mjs` in `dist/`). It is a `pack.entry` and a knip entry without being an export; renaming it breaks every job.
- `src/host.ts` is sent whole to each host and run with `node -e`, so it imports only `node:` modules, and its mode dispatch stays at the end of the file, after every declaration it calls. It is a `pack.entry` and a knip entry like the supervisor.
- A host whose `address` in the config is an absolute folder runs on this machine with that folder as its home (`localTransport`); the tests rely on it. They also lower the busy rule's limits (`HEAVY_HOST_MIN_DISK_GB`, `HEAVY_HOST_MIN_MEM_GB`, `HEAVY_HOST_MAX_OTHERS`), because a CI runner has under 15 GB of disk.
- `FLEETJOBS_CONFIG` replaces `~/.config/fleetjobs/config.json`. The `live` vitest project (`test/live/*.live.ts`, `pnpm test:live`, never in CI) drives the heavy at `FLEETJOBS_BIN` (default `dist/cli.mjs`) on this machine, on servarica and through the skills repo's `oom-test.sh` scenario D; `local.heavy: 0` also needs `idle: 0`, or an idle machine still runs jobs.
- A test that starts jobs sets `HEAVY_DIR` to a temporary folder, or its jobs land in the real store at `~/.local/state/fleetjobs`.
- `docs/` is a Nuxt app and a workspace package. Its build and `pnpm check:doctor` check it; the root lint and format skip it. Deploy settings are in `docs/README.md`.

## Quick checks

| Change                        | Command                               |
| ----------------------------- | ------------------------------------- |
| One module                    | `pnpm test run test/<module>.test.ts` |
| Lint and format changed files | `vp check --fix <files>`              |
| Lint, format, types and words | `pnpm check`                          |
| Unused files and exports      | `pnpm knip`                           |
| Everything before a PR        | `pnpm ready`                          |
| Vite Doctor, strict           | `pnpm check:doctor`                   |

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- If a change contradicts a statement in a doc, fix that statement in the same commit. Docs describe the current state.
- Product terms live in `.agents/glossary.md`; use its words in code, docs and messages.
- PR titles are conventional commits (`type(scope): summary`, lowercase after the colon), because the squash merge lands the title on main and uppt builds the changelog from it.
