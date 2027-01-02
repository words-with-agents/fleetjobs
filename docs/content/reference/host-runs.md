---
title: Runs on a host
description: Leave rules, command word lists, file copy exclusions, forwarded environment variables, busy thresholds, and mirror cleanup on hosts.
navigation.order: 4
icon: i-lucide-arrow-left-right
---

These rules decide which jobs leave, what copies to and from a host, when a host is busy, and when mirrors are deleted.

## Rules for leaving

A job runs on a host only when every rule passes; waiting lines omit the first row.

| Rule | Waiting reason (`<why>`) |
| --- | --- |
| `FLEETJOBS_LOCAL=1` not set, at least one host in [Config file](/reference/config) | (not printed) |
| Command matches remote words and no local words (lifted by `FLEETJOBS_REMOTE=1`) | `only builds, tests, typechecks and lint run elsewhere` |
| Inside a git checkout | `it is not in a git checkout` |
| `origin` matches no `never` pattern | `the config keeps <pattern> here` |
| No argument holds `$HOME` outside checkout root, or `/tmp/` | `it names files outside the checkout` |
| No argument names a file git ignores, except in `node_modules`, `dist`, `.nuxt` or `.vitehub` | `it names <path>, which git ignores` |
| No argument or non-session variable holds `127.0.0.1`, `localhost` or `[::1]` with a port or after `://` | `it names a service on this machine (<address>)` |
| No non-session variable matching `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `KEY`, `AUTH`, `CREDENTIAL`, `COOKIE`, or `SESSION` (any case) | `it sets variables that look like secrets: <names>` |
| No `.env`, `.env.*`, `.dev.vars*`, or untracked `*.pem` within four levels (exempts `*.example`, `*.sample`, `*.template` and `.env.dist`; skips `node_modules`, `.git`) | `<path> holds secrets` |
| Checkout root `.npmrc` has no `_auth` | `.npmrc holds a token` |
| Checkout root has `pnpm-lock.yaml` or `package-lock.json` (lifted by `FLEETJOBS_REMOTE=1`, skipping install) | `the checkout has no lockfile to install from` |
| No `pnpm-lock.yaml` or `package-lock.json` in the working directory or a folder between it and the checkout root (lifted by `FLEETJOBS_REMOTE=1`) | `<folder> installs from its own lockfile` |

## Command word lists

Arguments split on whitespace and match by basename after `/`. Values after `-t`, `--testNamePattern`, `-g`, `--grep`, `-m`, or `--message` are skipped. After `vp run`, `-t` takes no value. With `pnpm`, `npm`, `yarn` or `bun`, a script name in neither list adds the words of that script and the scripts it calls from the working directory's `package.json`. This includes npm and pnpm pre- and post-scripts. Paths and local services count even with `FLEETJOBS_REMOTE=1`. Commands that change directories or select another package or workspace stay here in automatic mode. An argument that holds `node_modules/playwright/`, `node_modules/@playwright/` or `node_modules/cypress/` keeps the job here.

```text [Remote words (allowed)]
tsc, vue-tsc, tsgo, typecheck, type-check, typecheck:*, vitest, test, test:*, lint, lint:*, eslint, oxlint, biome, knip, vite-doctor, doctor, doctor:*, build, build:*, pack, generate, check, check:*, --noEmit, *#build, *#test, *#typecheck, *#lint, *#check, *typecheck*.{mjs,js,ts}
```

```text [Local words (keep the job here unless FLEETJOBS_REMOTE=1)]
install, i, add, remove, rm, update, up, upgrade, link, unlink, dlx, create, init, publish, deploy, release, changeset, dev, serve, preview, start, watch, --watch, -w, playwright, cypress, *e2e*, docker, docker-compose, wrangler, migrate, db:*, prisma, drizzle-kit
```

## Copy, install, and execution

| Stage | Behavior |
| --- | --- |
| Copy in | `rsync` syncs the checkout and uncommitted changes to `~/overflow/mirror<checkout path>`. Every file git tracks goes, except the secrets below. Files inside submodules stay here |
| Never copied in | `.git`, `/.fleetjobs-*`, `/.pnpm-store/`, `.env`, `.env.*` and `.dev.vars*` (except `*.example`, `*.sample`, `*.template` and `.env.dist` that git tracks) |
| Copied in only when git tracks it | Files over 50 MB, `node_modules`, `*.pem`, `.output/`, `.wrangler/`, `.data/`, `coverage/`, `.turbo/`, `.cache/`, `.vercel/`, `.netlify/`, `*.log`, `.DS_Store`, and gitignored files except `dist`, `.nuxt` and `.vitehub` |
| Install | With a lockfile, the host reinstalls when `node_modules` is missing or a lockfile, source `package.json`, `patches/*`, `pnpm-workspace.yaml`, `.npmrc` or `.pnpmfile.cjs` changes. If installation failed with the same inputs, the host returns `203` without retrying until you [clear the failure marker](/reference/troubleshooting). Runs `pnpm install --frozen-lockfile --prefer-offline` or `npm ci --no-audit --no-fund` with `CI=1`; pnpm packages are hard-linked from `~/overflow/store`, which mirrors share. Projects with a root `pnpm:devPreinstall` hook keep a private store so pnpm can run the hook before linking packages. Prints `fleetjobs: installing dependencies on <host>, once per lockfile`. A failed install prints the log's path on the host, its first error line with the 11 lines after it, and its last 15 lines |
| Run | Runs under `nice -n 10` and `bwrap`, one job per checkout per host (a second waits with `another job of this checkout runs on <host>`). Dropping SSH sends `TERM`, then `KILL` 30 s later; a refused job runs locally without trying another host. Stderr streams as the job runs; stdout arrives when the host's result stands, and is dropped when the job [reruns locally](/guide/trust) |
| Copy back | Files and symlinks the job added or changed, whatever their time (never `.git`, `.fleetjobs-*`, the root `.pnpm-store`, or a `node_modules` beside a `package.json` the job left untouched) are SHA-256 verified. A file that is gone from the host by then is left out. A failed copy-back is tried once more; a second failure names the file or the error and turns exit `0` into `74` (nonzero exits stand) |

## Environment variables

Non-session caller variables travel on SSH's first input line and overlay the host's environment. Session variables drop before secret checks, so `SSH_AUTH_SOCK` or `XDG_SESSION_ID` never blocks a run. Forwarded values save in `env`; secret names save in `secretEnv`.

| Variable | Value on host |
| --- | --- |
| `HOME` | Host's `HOME` |
| `PATH` | `$HOME/.local/bin`, `$HOME/.npm-global/bin`, `/usr/local/bin` prepended (also before `node`). The job also gets `node_modules/.bin` of its folder and of the checkout before those, so it runs the project's version of a tool the host has too |
| `TMPDIR` | Each job gets a folder under `/tmp/fleetjobs-<uid>` (overrides caller). Its empty `node_modules` keeps tools from reaching `/tmp/node_modules`. The host removes the folder on exit. Later runs retry cleanup of abandoned folders over a day old. |
| `VITEST_MAX_WORKERS` | Half the host's CPUs (overrides caller) |
| `LANGUAGE` | `en` (overrides caller) |

::collapsible{name="the full list"}
```text [Session variables that never travel to a host]
HOME, USER, LOGNAME, PATH, SHELL, PWD, OLDPWD, SHLVL, _, HOSTNAME, HOSTTYPE, OSTYPE, MACHTYPE, MAIL, MOTD_SHOWN, TMPDIR, TMP, TEMP, LANG, LANGUAGE, LC_*, SSH_*, XDG_*, DISPLAY, WAYLAND_DISPLAY, XAUTHORITY, DBUS_*, SESSION_MANAGER, DESKTOP_SESSION, GNOME_*, GDM*, KDE_*, GTK_*, QT_*, GPG_*, GIO_*, TERM, TERM_*, COLORTERM, COLUMNS, LINES, VTE_*, KONSOLE_*, TMUX*, STY, WINDOW, LS_COLORS, LESS*, PAGER, GIT_PAGER, EDITOR, VISUAL, GIT_EDITOR, HIST*, PS1..PS4, PROMPT_COMMAND, INVOCATION_ID, JOURNAL_STREAM, MANAGERPID*, SYSTEMD_*, MEMORY_PRESSURE_*, NOTIFY_SOCKET, LISTEN_*, DOCKER_HOST, npm_*, INIT_CWD, PNPM_HOME, NVM_*, VOLTA_*, FNM_*, AI_AGENT, MCP_*, VSCODE_*, the prefixes the agent and wrapper hosts set (CLAUDE_*, CODEX_*, CURSOR_*, and the wrapper host's own), FLEETJOBS_CONFIG, FLEETJOBS_DIR, FLEETJOBS_MAX, FLEETJOBS_LOCAL, FLEETJOBS_REMOTE, FLEETJOBS_SLICE, FLEETJOBS_NO_SCOPE, FLEETJOBS_OOM_WAIT, FLEETJOBS_NIGHT_RUN, FLEETJOBS_MAINTENANCE, FLEETJOBS_ABANDON, FLEETJOBS_HOST_*
```
::

## Probes and busy thresholds

Probes report free slots and busy reasons (or `down: <ssh error>`). Without host CPU pressure metrics, pressure counts as 100%.

| Busy reason | Trigger |
| --- | --- |
| `overflow is off (no ~/overflow/ENABLED)` | Enable file missing on host |
| `under 3 GB free` | Free memory below `FLEETJOBS_HOST_MIN_MEM_GB` (`3`) |
| `under 15 GB disk` | Home filesystem free disk below `FLEETJOBS_HOST_MIN_DISK_GB` (`15`) |
| `CPU pressure <p>%, other processes use <n>% of the CPUs` | CPU pressure >= 40% and non-fleetjobs CPU >= `FLEETJOBS_HOST_MAX_OTHERS` (`25%`) |

## Mirror cleanup

Mirrors keep `node_modules` between jobs and are deleted after 3 days unused, or oldest-first under 30 GB free (`FLEETJOBS_HOST_KEEP_FREE_GB`). Eviction also deletes the files in `~/overflow/store` that no mirror links, and stops doing so when a job starts installing, leaving the rest for a later eviction. Active mirrors and those used in the last hour stay; deletions and failures log to `~/overflow/evicted.log`.
