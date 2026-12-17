# fleetjobs

fleetjobs runs coding agents' builds and tests on whichever machine finishes them first. It ships a library and the `fleetjobs` and `fj` bins, and an agent skill at `skills/fleetjobs/SKILL.md`. `docs/` is the docs site (fleetjobs.wordswithagents.com), a separate Nuxt app on ViteHub Docs.

Entries: `src/index.ts` (`submit`, `wait`, `status`, `cancel`), `src/schedule.ts` (the `./schedule` subpath), `src/schema.ts` (types and `JOB_SCHEMA`, the `./schema` subpath), `src/cli.ts` (the bins, which answer `--version` before loading `src/main.ts`).

Modules:

- `src/main.ts`: argument parsing, usage text and every command's output, through readerly.
- `src/jobs.ts`: the client side. `submitJob` starts a supervisor, `follow` streams a job's output, `listJobs`, `cancelJob`.
- `src/supervisor.ts`: a detached process per job. It takes a slot, runs the job here or on a host, and writes the job record. It is the only writer of `job.json`.
- `src/store.ts`: the store on disk (`jobs/`, `keys/`, `queue.lock`, `log/jobs.jsonl`), the lock, the shared config file reader and the abandon rule.
- `src/policy.ts`: `schedule()`, the pure scheduler.
- `src/local.ts`: this machine's rules: pressure and memory gates, slot counts, one systemd scope per job, `FLEETJOBS_MAX`, the retry after an out-of-memory kill.
- `src/night.ts`: the night queue for jobs killed for memory twice.
- `src/remote.ts`: which jobs may leave, host probes, one run on a host. `src/transport.ts` is ssh and rsync, or a folder for tests. `src/host.ts` is the host side.
- `src/trust.ts`: the trust table that decides which remote results run here again.
- `src/log.ts` and `src/replay.ts`: the job log reader, and the replay of the scheduler over the job log.

## Rules

- **No backwards compatibility.** When a format, flag, name or behaviour changes, delete the old one in the same change: no alias, fallback, migration, redirect or deprecation period, and no comment, test or doc about what it used to be. Code that reads the user's installed framework version or another tool's current format is not compatibility code.
- A change to an exported name or signature is a breaking change: put `!` in the commit title and delete the old name.
- `schedule()` is pure: it reads a `QueueState` and touches no clock, disk or network.
- Only a job's owner (its supervisor) writes its `job.json`.

## Easy to break

- The public API is the entries in `vite.config.ts` (`pack.entry`). A new subpath needs an entry there, an `exports` entry in `package.json`, and an entry in `knip.jsonc`.
- `src/supervisor.ts` runs as its own process, started by path from `src/jobs.ts` (`supervisor.ts` under the tests, `supervisor.mjs` in `dist/`). It is a `pack.entry` and a knip entry without being an export; renaming it breaks every job.
- `src/host.ts` is sent whole to each host and run with `node -e`, so it imports only `node:` modules, and its mode dispatch stays at the end of the file, after every declaration it calls. It is a `pack.entry` and a knip entry like the supervisor.
- A host whose `address` in the config is an absolute folder runs on this machine with that folder as its home (`localTransport`); the tests rely on it. They also lower the busy rule's limits (`FLEETJOBS_HOST_MIN_DISK_GB`, `FLEETJOBS_HOST_MIN_MEM_GB`, `FLEETJOBS_HOST_MAX_OTHERS`), because a CI runner has under 15 GB of disk.
- `FLEETJOBS_CONFIG` replaces `~/.config/fleetjobs/config.json`. The `live` vitest project (`test/live/*.live.ts`, `pnpm test:live`, never in CI) drives the CLI at `FLEETJOBS_BIN` (default `dist/cli.mjs`) on this machine, on the ssh host `FLEETJOBS_LIVE_HOST` (default `servarica`) and through scenario D of `oom-test.sh` in the skills checkout at `FLEETJOBS_SKILLS` (default `~/onmax/skills`); `local.heavy: 0` also needs `idle: 0`, or an idle machine still runs jobs.
- A test that starts jobs calls `settle()` from `test/settle.ts` before it removes its store: a supervisor still writes its log line and prunes after its job is done, so removing the store first fails with "directory not empty".
- A test that starts jobs sets `FLEETJOBS_DIR` to a temporary folder, or its jobs land in the real store at `~/.local/state/fleetjobs`.
- The README stays at 600 words or fewer, and its commands and output come from a run.
- `docs/` is a Nuxt app and a workspace package. Its build and `pnpm check:doctor` check it; the root lint and format skip it. Deploy settings are in `docs/README.md`.

- `skills/fleetjobs/SKILL.md` and the docs page `docs/content/guide/agents.md` tell agents what `fj` does. Change them with the command line or the limits. The exit codes have one table, in `docs/content/reference/cli.md`.
- `docs/STRUCTURE.md` lists every docs page with its kind, its word budget and what it holds. Read it before you add or move a page, and keep a fact on the one page that holds it.
- The job record (`fleetjobs/job@1`) is documented in `docs/content/reference/job.md` from `src/schema.ts`; a field added there needs a row there.

## Quick checks

| Change                        | Command                               |
| ----------------------------- | ------------------------------------- |
| One module                    | `pnpm test run test/<module>.test.ts` |
| Lint and format changed files | `vp check --fix <files>`              |
| Lint, format, types and words | `pnpm check`                          |
| Unused files and exports      | `pnpm knip`                           |
| Everything before a PR        | `pnpm ready`                          |
| README and docs wording       | `pnpm lint:words`                     |
| Live run on real hosts        | `pnpm build && pnpm test:live`        |
| Vite Doctor, strict           | `pnpm check:doctor`                   |

- `pnpm test:live` drives a real binary (`FLEETJOBS_BIN`, default `dist/cli.mjs`) in a temporary store and config (`FLEETJOBS_CONFIG`, which `src/local.ts` reads in place of `~/.config/fleetjobs/config.json`), on this machine and a real host. It never runs in CI. In its config, `local.heavy: 0` keeps heavy jobs off this machine only with `idle: 0` too.
- `fleetjobs` refuses `pnpm store prune` with exit 64 unless `FLEETJOBS_MAINTENANCE` is set (`refusal` in `src/local.ts`).

## Conventions

- Comments say why, never what.
- A `catch` that swallows an error says why in one line.
- A fallback needs a caller that produces that input.
- If a change contradicts a statement in a doc, fix that statement in the same commit. Docs describe the current state.
- Product terms live in `.agents/glossary.md`; use its words in code, docs and messages.
- PR titles are conventional commits (`type(scope): summary`, lowercase after the colon), because the squash merge lands the title on main and uppt builds the changelog from it.
