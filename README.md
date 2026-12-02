# Crucible for opencode

An adversarial design loop, run as an [opencode](https://opencode.ai) (v2) plugin.

Two agents argue about a design and the plugin referees. An **Architect** writes and revises the
design; a **Falsifier** attacks it with findings that must cite a requirement, a section of the
design, and recorded evidence; the plugin validates every claim, decides what gates convergence,
and stops the loop. The result is a design that survived an attack, or an honest statement of what
is still open.

```
eliciting → designing → (falsifying → responding)* → terminal
```

## Why a referee

An adversarial loop is only as good as its gate. The plugin owns the gate, and it is strict about
what counts:

- **Evidence must be real.** An executable claim cites an artifact the plugin itself captured from a
  command the agent actually ran, in the current round, with its exit code, git revision, script
  digest and environment. A record that masks its exit status (`|| true`, a trailing `; echo done`,
  a check piped into another command) is kept but cannot back a binding finding.
- **Citations must resolve.** A finding's requirement ids must exist in the ledger and its
  `artifact_ref` must name a file that exists.
- **Nothing gates unanswered.** A response that skips a blocker or major the Architect has never
  answered is refused. A finding leaves the board only through a disposition or the user's ruling,
  never because the Falsifier stopped raising it.
- **Fixes are checked.** An acceptance that rests on fixes made in the same round waits for one more
  Falsifier pass over them.
- **Evidence is independent.** The Architect's own artifacts cannot back a finding against it, and
  the Falsifier never sees the Architect's rationale.

## Install

From npm:

```jsonc
// opencode.jsonc
{ "plugin": ["@serhaturtis/opencode-crucible"] }
```

Or from a checkout, which registers it as a local plugin:

```sh
./deploy-crucible.sh
```

## Use

In any session:

```
/crucible <what you want designed>
```

The Referee drafts a brief and a must-only requirement seed from your conversation, asks you to
approve them and to choose the effort (fast / standard / deep / exhaustive), then runs the loop in
child sessions and reports. Other forms:

```
/crucible list              runs in this worktree
/crucible status [slug]     phase, findings, coverage, escalations
/crucible escalations       everything that needs your ruling
/crucible pause | resume | stop
/crucible decide F-003 resolved | accepted_risk | reopen
/crucible config            a run's settings
```

A run can also **decompose**: once the root design is clean, the Architect splits it into subsystem
runs with namespaced requirements, traced back to the system's; the plugin runs them in dependency
order and the root then reviews their integration.

The sidebar shows every live design, its round and score, what needs you, and each subsystem.

## What the agents may do

Dispatched agents run unattended, so the plugin sets their boundaries:

- They write only inside their own run directory (and a per-run scratch directory under the system
  temp dir), and never the plugin's state.
- The Falsifier never edits the design; the Architect never edits the review log.
- Read-only git only; destructive and repository-changing commands are refused, as is `rm -rf .git`.
- A turn that goes silent past the inactivity window (default 10 minutes, longer while a tool runs)
  is aborted and retried once. Processes a turn leaves behind are killed when it ends.

It is a guard, not a sandbox: commit your work before a run.

## Layout

```
src/
  core.ts          the rules: state, the validation ladder, convergence (pure, no I/O)
  protocol.ts      the contract the agents follow (served by design_protocol)
  shared.ts        predicates shared by the rules, the server and the TUI
  paths.ts         where the plugin and each worktree keep their files
  server.ts        plugin registration and the bus event loop
  server/          state · store · evidence · reporting · decomposition · scheduler · guards · tools · prompts
  tui.ts           the sidebar plugin
docs/design/<slug>/
  00-brief.md … 08-open-issues.md, and .crucible/ (state, verdicts, responses, evidence, refusals, commands)
```

## Develop

```sh
./ci.sh            # what a release needs: locked install, typecheck, tests, build, package check
bun run verify     # strict typecheck, then the tests
bun run build      # dist/server.js
```

Tests need no opencode and no model: an end-to-end harness drives the plugin through a fake host.
There is no hosted CI; `ci.sh` is the check, and it runs with opencode's embedded Bun.

## License

MIT
