# Structure of the docs

Each page under `docs/content/` has one job and a budget. Keep a page to both when you edit it, and add a row here before you add a page.

## The reader

A developer who runs many coding agents on one Linux machine, and the agents themselves, which arrive from the homepage prompt or the `fleetjobs` skill. In the first hour they want `fj` installed, one command run through it with output they can recognise, and a block in `AGENTS.md` so every agent uses it. In the first week they add a host, and they look up why a job waited, why it stayed on this machine, and what an exit code or a `fleetjobs:` line asks them to do.

## Pages

Budget is the page's prose words, outside code blocks and tables. A quick start or a guide shows its first command within 160 words. A fact is stated on one page, and the other pages link to it.

Site total: at most 5,584 words of prose and tables. Code blocks and output are outside it. A new row or sentence takes the place of one that leaves.

| Page | Kind | Title | Budget | Holds |
| --- | --- | --- | --- | --- |
| `index.md` | home | fleetjobs | 140 | The hero with its four slots (the one copy of the agent prompt, install, two commands, their output) and two short sections that link to the quick start, placement and hosts. |
| `guide/index.md` | entry | Introduction | 150 | What fleetjobs is, the terms a new user meets (job, lane, slot, host) in one sentence each, one command without its output, when to use something else, three next links. |
| `guide/installation.md` | quick start | Quick start | 320 | What you need before you start, then four steps with their output: install and `fj --version`, run a command, `fj submit` with `fj status`, then `fj wait <id>` and its exit code as the check. |
| `guide/agents.md` | guide | Set up your agents | 320 | The block to paste into `AGENTS.md`, which names the commands an agent runs, the command that downloads the shipped skill, the `fleetjobs:` lines an agent will read, the traps (stdin, the same command twice, a shell that times out) and what an agent leaves to fleetjobs. |
| `guide/hosts.md` | guide | Add a host | 300 | What the host needs, the file that turns it on, the config entry, a check that has to leave this machine with the lines it prints, what the reader sees when the job ran here instead, and how to pause or remove a host. |
| `guide/night.md` | guide | Run the night queue | 300 | How a job gets there, how to schedule `fj night run`, and list, show, accept and reject with their output and the six states. |
| `guide/placement.md` | concept | Placement | 520 | One flowchart from the command to the rerun; then supervisor and scheduler, the five slots, the order, "finishes first", what a run on a host does in five lines, dev servers outside the queue, the memory retry, and a Limits table with every threshold. |
| `guide/trust.md` | concept | Trust | 200 | When a result from a host stands and when the job runs here again, what a disagreement costs, and the `trust.json` entry with how to reset it. |
| `reference/cli.md` | reference | Commands | 300 | The global flags; the seven commands, each with its usage line, its flags, an example and the errors it prints; then the one exit code table, with what to do for each code. |
| `reference/config.md` | reference | Config file | 150 | The path, when it is read, what happens when it does not parse, and the `local`, `hosts` and `never` fields with defaults. |
| `reference/environment.md` | reference | Environment variables | 120 | Every `FLEETJOBS_*` variable with its default and exact value rule, in two tables: read from the `fj` call, and read on a host. |
| `reference/host-runs.md` | reference | Runs on a host | 200 | The rules that decide whether a job may leave, each with the reason the waiting line prints; the word lists; what is copied there and back; which variables travel; when a host is busy; when mirrors are deleted. |
| `reference/job.md` | reference | Job record and store | 120 | The `fleetjobs/job@1` fields, the exit codes and `why` values found in `attempts`, and the files of the store with how long each is kept. |
| `reference/api.md` | reference | Library API | 220 | The three entries: `submit`, `wait`, `status`, `cancel` with options; `schedule`, `explainSchedule` and `replay` with `QueueState`, `Decision`, `ReplayOptions` and `ReplayReport` as code, each field with its meaning and unit. The other types are in the package's `.d.mts`. |
| `reference/troubleshooting.md` | reference | Troubleshooting | 300 | Seven literal `fleetjobs:` and `fj:` messages as headings, each with its cause and its fix. A message that states its own fix has no entry. |

## What the docs leave out

| Kind of fact | Why |
| --- | --- |
| Internals a user can neither see nor change: locks, poll intervals, marker files, ssh keep-alive | Nothing to run or configure. |
| How mirrors are found for deletion, beyond the four rules a user sees | The reader needs when a mirror is deleted. |
| Test and development hooks | They are in `AGENTS.md`. |
| Flags inherited from readerly that nobody checked on fleetjobs | A row is added once someone runs the flag. |
| Exit codes nothing emits or no caller sees | A reader looks up a code they saw. |
| Messages that name one machine or one person | They describe one setup. |
| Messages that state their own fix, such as a usage error | The message is the documentation. |
| Types a caller never builds or reads by hand | They are in the package's `.d.mts`. |
