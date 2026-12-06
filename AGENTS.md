# fleetjobs

fleetjobs runs coding agents' builds and tests on whichever machine finishes them first. It ships a library and the `heavy` and `fleetjobs` bins. So far the repository holds the shared types (`src/schema.ts`), a first-in-first-out `schedule()` (`src/schedule.ts`), stub `submit`, `wait`, `status` and `cancel` (`src/index.ts`), and the CLI (`src/cli.ts`, `src/main.ts`), whose commands print "not implemented". The docs site (fleetjobs.loadsheet.dev) is added by a later unit; there is no `docs/` yet.

## Rules

- The repository is private, so `release.yaml` publishes without `--provenance` and `publishConfig` has no `provenance`. Restore both when the repository goes public.
- Exported names and signatures stay stable; a change to one is a breaking change.
- `schedule()` is pure: it reads a `QueueState` and touches no clock, disk or network.
- Only a job's owner (its supervisor) writes its `job.json`.

## Easy to break

- The public API is the entries in `vite.config.ts` (`pack.entry`). A new subpath needs an entry there, an `exports` entry in `package.json`, and an entry in `knip.jsonc`.
- `pnpm lint:words` and the docs steps need `docs/`, which does not exist yet; `lint:words` only reads `README.md` until it does.
- `pnpm-workspace.yaml` lists only `.`; the docs unit adds `docs`.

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
