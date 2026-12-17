---
title: Runs on a host
description: Leave rules, command word lists, file copy exclusions, forwarded environment variables, busy thresholds, and mirror cleanup on hosts.
navigation.order: 4
icon: i-lucide-arrow-left-right
---

Exact rules governing when a job may leave this machine, what travels to and from a host, when a host counts as busy, and when mirrors are deleted.

## Rules for leaving

A job may run on a host only when every rule below passes; otherwise it runs locally. Waiting lines omit the first three reasons.

| Rule | Waiting reason (`<why>`) | What lifts it |
| --- | --- | --- |
| Heavy lane only | `light jobs run here` | Omit `--light` |
| Local override not set | `FLEETJOBS_LOCAL=1 keeps it here` | Unset `FLEETJOBS_LOCAL` |
| At least one host configured | `the config lists no hosts` | Add a host in [Config file](/reference/config) |
| Command matches remote words and no local words | `only builds, tests, typechecks and lint run elsewhere` | Set `FLEETJOBS_REMOTE=1` |
| Working directory is inside a git checkout | `it is not in a git checkout` | Run inside a git repository |
| `origin` remote matches no `never` pattern | `the config keeps <pattern> here` | Edit `never` in config |
| No argument holds `$HOME` outside the checkout root, or `/tmp/` (paths like `/etc/hosts` or `/var/data` do not block) | `it names files outside the checkout` | Pass paths inside the checkout |
| Caller set no non-session variable matching `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `KEY`, `AUTH`, `CREDENTIAL`, `COOKIE`, or `SESSION` (any case) | `it sets variables that look like secrets: <names>` | Unset those variables |
| No `.env`, `.env.*`, `.dev.vars*`, or `*.pem` within four levels of checkout root (exempts `*.example`, `*.sample`, `*.template`, `.env.dist`; skips `node_modules` and `.git`) | `<path> holds secrets` | Remove or move secret files |
| Checkout root `.npmrc` contains no `_auth` | `.npmrc holds a token` | Remove `_auth` from `.npmrc` |
| Checkout root has `pnpm-lock.yaml` or `package-lock.json` | `the checkout has no lockfile to install from` | Add a lockfile, or set `FLEETJOBS_REMOTE=1` (skips install) |

## Command word lists

Each argument splits on whitespace (so words inside `sh -c "pnpm test"` count) and matches by basename after `/`. Values after `-t`, `--testNamePattern`, `-g`, `--grep`, `-m`, or `--message` are skipped.

```text [Remote words (allowed)]
tsc, vue-tsc, tsgo, typecheck, type-check, typecheck:*, vitest, test, test:*, lint, lint:*, eslint, oxlint, biome, knip, build, build:*, pack, generate, check, check:*, --noEmit, *#build, *#test, *#typecheck, *#lint, *#check, *typecheck*.{mjs,js,ts}
```

```text [Local words (keep the job here unless FLEETJOBS_REMOTE=1)]
install, i, add, remove, rm, update, up, upgrade, link, unlink, dlx, create, init, publish, deploy, release, changeset, dev, serve, preview, start, watch, --watch, -w, playwright, cypress, *e2e*, docker, docker-compose, wrangler, migrate, db:*, prisma, drizzle-kit
```

## Copy, install, and execution

| Stage | Behavior |
| --- | --- |
| Copy in | `rsync` copies the checkout and uncommitted changes to `~/overflow/mirror<checkout path>`, skipping files over 50 MB (`--max-size=50m`) |
| Excluded on copy in | `node_modules`, `.git`, `.env*`, `.dev.vars*`, `*.pem`, `.output/`, `.wrangler/`, `.data/`, `coverage/`, `.turbo/`, `.cache/`, `.vercel/`, `.netlify/`, `*.log`, `.DS_Store`, `/.fleetjobs-*`, and gitignored files except `dist` and `.nuxt` |
| Dependency install | Runs once per hash of `pnpm-lock.yaml`, `package-lock.json`, `pnpm-workspace.yaml`, `.npmrc`, `.pnpmfile.cjs`, every `package.json`, and `patches/` with `CI=1`. Uses `pnpm install --frozen-lockfile --prefer-offline` or `npm ci --no-audit --no-fund`, printing `fleetjobs: installing dependencies on <host>, once per lockfile` |
| Execution | Runs under `nice -n 10` and `bwrap` while streaming stdout and stderr back. One host runs one job per checkout at a time; a second waits with `another job of this checkout runs on <host>`. Host messages use the host's own hostname up to its first dot, not the config `name` |
| Disconnect or refusal | Dropping SSH sends `TERM`, then `KILL` 30 seconds later. If a host refuses a job, that job runs locally and does not try any host again in that call |
| Copy back | Host lists written files as `<sha256>  <path>` (never `node_modules`, `.git`, or `.fleetjobs-*`). Each copied file is verified by SHA-256; copy-back failure or mismatch turns exit `0` into `74` (nonzero exits stay unchanged) |

## Environment variables

Caller variables outside the session list travel on SSH's first input line (not the command line) and overlay the host's environment. Session variables drop before the secret check, so `SSH_AUTH_SOCK` or `XDG_SESSION_ID` never keeps a job local. The job record keeps forwarded values in `env` and secret variable names only in `secretEnv`.

| Host variable | Value set on the host |
| --- | --- |
| `HOME` | The host's own `HOME` |
| `PATH` | `$HOME/.local/bin`, `$HOME/.npm-global/bin`, and `/usr/local/bin` prepended (also applied before running `node` over SSH) |
| `TMPDIR` | `/tmp/fleetjobs-<uid>` (overrides caller) |
| `VITEST_MAX_WORKERS` | Half the host's CPUs (overrides caller) |
| `LANGUAGE` | `en` (overrides caller) |

::collapsible{name="the full list"}
```text [Session variables that never travel to a host]
HOME, USER, LOGNAME, PATH, SHELL, PWD, OLDPWD, SHLVL, _, HOSTNAME, HOSTTYPE, OSTYPE, MACHTYPE, MAIL, MOTD_SHOWN, TMPDIR, TMP, TEMP, LANG, LANGUAGE, LC_*, SSH_*, XDG_*, DISPLAY, WAYLAND_DISPLAY, XAUTHORITY, DBUS_*, SESSION_MANAGER, DESKTOP_SESSION, GNOME_*, GDM*, KDE_*, GTK_*, QT_*, GPG_*, GIO_*, TERM, TERM_*, COLORTERM, COLUMNS, LINES, VTE_*, KONSOLE_*, TMUX*, STY, WINDOW, LS_COLORS, LESS*, PAGER, GIT_PAGER, EDITOR, VISUAL, GIT_EDITOR, HIST*, PS1..PS4, PROMPT_COMMAND, INVOCATION_ID, JOURNAL_STREAM, MANAGERPID*, SYSTEMD_*, MEMORY_PRESSURE_*, NOTIFY_SOCKET, LISTEN_*, DOCKER_HOST, npm_*, INIT_CWD, PNPM_HOME, NVM_*, VOLTA_*, FNM_*, CLAUDECODE, CLAUDE_*, ANTHROPIC_*, CODEX_*, AI_AGENT, MCP_*, T3_*, T3CODE_*, VSCODE_*, CURSOR_*, FLEETJOBS_CONFIG, FLEETJOBS_DIR, FLEETJOBS_MAX, FLEETJOBS_LOCAL, FLEETJOBS_REMOTE, FLEETJOBS_SLICE, FLEETJOBS_NO_SCOPE, FLEETJOBS_OOM_WAIT, FLEETJOBS_NIGHT_RUN, FLEETJOBS_MAINTENANCE, FLEETJOBS_ABANDON, FLEETJOBS_HOST_*
```
::

## Probes and busy thresholds

Probes return free slots and any busy reason. Without host CPU pressure metrics, pressure counts as 100%, so only other processes' CPU share decides.

| Rule | Value |
| --- | --- |
| Probe interval | At most every 15 seconds (2 minutes while down; 1 minute rest after refusing a job) |
| Probe timeout | Over 10 seconds counts as down (`down: <ssh error>`) |
| Copy-time estimate | Duration of the last copy to that host (10 seconds before the first copy) |
| Busy: overflow disabled | `overflow is off (no ~/overflow/ENABLED)` |
| Busy: low memory | `under 3 GB free` (`FLEETJOBS_HOST_MIN_MEM_GB`) |
| Busy: low disk | `under 15 GB disk` on the home filesystem (`FLEETJOBS_HOST_MIN_DISK_GB`) |
| Busy: other CPU load | `CPU pressure <p>%, other processes use <n>% of the CPUs` when CPU pressure >= 40% and non-fleetjobs CPU >= 25% (`FLEETJOBS_HOST_MAX_OTHERS`; fleetjobs' own CPU time is subtracted) |

## Mirror cleanup

Mirrors keep their `node_modules` between jobs and are cleaned automatically.

| Rule | Behavior |
| --- | --- |
| Age limit | Mirrors unused for 3 days are deleted |
| Disk floor | While free disk is under 30 GB (`FLEETJOBS_HOST_KEEP_FREE_GB`), least-recently-used mirrors are deleted until 30 GB are free |
| Protected mirrors | Never deleted while a slot runs in the mirror or if used in the last hour |
| Eviction log | Deletions and failures append `<ISO time> <path>: <message>` to `~/overflow/evicted.log` |
