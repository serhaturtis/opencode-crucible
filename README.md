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

## Rules and reasons

An adversarial loop is only as good as its gate. The plugin owns the gate. Each rule below says what
it refuses, holds or downgrades, and what goes wrong without it:

| Rule | Refuses, holds or downgrades | Because |
| --- | --- | --- |
| Citations resolve | A finding citing a requirement id outside the ledger, a constraint the constraints document does not define, a subsystem the run does not have, or a file that does not exist. The refusal lists what can be cited | A fabricated citation reads as a real gap, and the loop chases a problem nobody asked for |
| Round and revision match | A verdict for another round; a response for another revision, or for a finding not on the board | A late message from a replaced turn would be scored as this round's |
| Evidence is captured, not described | For a dispatched agent, executable or model-checked evidence whose command did not run with the shell tool that turn: the plugin records what the shell printed and its exit code, with the git revision, script digest and environment, never what the agent types. Such a claim cannot cite an authoritative record either, since that class is typed in | An agent can describe any result. Only a command the plugin saw run is one |
| The exit status is the command's own | `cmd \|\| true`, a trailing `; echo done`, a command on the next line, a check piped into another command or run inside a command substitution or a shell script, a status print that follows a semicolon or `\|\|`, or exit 0 over a failure message: kept, marked suspect, unable to back a binding finding. `cmd; echo "exit=$?"` is recovered instead: the printed status is read back | These make a failing check look like a passing one; the trailer is the one habit that hides nothing |
| Evidence is fresh and independent | A binding finding on evidence from an earlier round, or recorded by the party it attacks. The Referee's records count, since it is the user's side | Evidence for an older revision cannot speak for the design under review, and self-attestation is not review. The Falsifier never sees the Architect's rationale |
| Nothing gates unanswered | A response that leaves a gating blocker or major without a disposition, unless it already waits for the user | A finding would leave the board as soon as the Falsifier stopped raising it |
| A rebuttal is checked | A rebuttal claiming verified executable or model-checked evidence without an artifact recorded this round. A rebuttal without verified strong evidence closes nothing: the finding goes to the user | "Wrong", unchecked, would close any finding |
| A held question stays | Re-raising a finding that awaits the user's ruling with something weaker than what it holds | A weaker re-raise would drop the user's question and the gate with it |
| Some questions are the user's | A finding the Falsifier marks `needs_adjudication` (a contradiction between two musts, say) through the Architect's answer; `accept_risk` or `wont_fix` on a verified blocker or major becomes the user's question too | The Architect cannot settle a conflict between requirements, nor accept a verified defect on its own |
| Fixes are attacked | An acceptance resting on fixes made in the same round waits for one more Falsifier pass | A fix nobody has attacked is a claim, not a result |
| A late requirement is attacked | A requirement can be added while the loop runs. An acceptance in the round it arrived in waits for one Falsifier pass that began after it, and each agent's next dispatch names it | The design would be accepted against a requirement nobody reviewed it for |
| Convergence is earned | `converged` needs zero binding blockers, majors within `majors_threshold`, no new blocker or major for `k` rounds, a complete coverage matrix and a design within `max_spec_lines`. The pass that verifies last-minute fixes is held to the coverage matrix too | Otherwise a design converges by being under-attacked: dimensions left unexamined, or a critic gone quiet |
| An honest alternative | Nothing gating, but exactly one new validated finding a round for `k` rounds, or a clean board at the round budget: `accepted_with_reservations`, never `converged`, and never under `strict` | It is the true name for a design that survives while it is still being improved |
| A stall is named | Gating findings open and their count not shrinking for `m` rounds: `no_progress`. The round budget: `budget_stopped`. The line budget: a notice, not a refusal | A loop that cannot end, or ends without saying why, is not a verdict |
| Rulings are final and recorded | A later response cannot undo the user's ruling; a ruling that changes a requirement is followed by an amendment that bumps the ledger's version and keeps the old text | Otherwise the record of why a requirement reads as it does is lost |
| Unattended agents are guarded | In child sessions, under every shell policy: catastrophic commands (`rm -rf /`, `~`, `.git` or the working directory; `dd` to a device; `curl … \| sh`; halting the machine), `truncate -s 0`, `find -delete`, every git subcommand but the read-only ones, and the same shell command a fourth time in a turn. Commands are read as a shell reads them, so quotes, variables and `-c` scripts hide nothing, while prose that merely mentions a command is left alone. The plugin's own state under `.crucible/` is never theirs to write, by path, link or redirect. Under `guarded`, also writes outside the run's own and scratch directories | They run without you, in your repository |
| An interrupt sticks | Interrupting a child session pauses the run (`user_interrupt`), and resume continues that same session. The host's own inactivity timeout retries once, then ends the run as `no_progress` | An interrupt that re-dispatched the agent at once was observed |
| A prompt pauses the clock | A child waiting for your permission is not watched for inactivity, from the moment the prompt arrives | The wait was recorded after a disk read that could outlast a short window, and the turn you were being asked about was aborted |
| Refusals are recorded | Every refused call, the plugin's own guard denials included, becomes a line with its reason in the run's `.crucible/refusals.jsonl` | A guard that refuses silently looks like a model that ignores you |
| Rules are stated where they bite | A refusal names what is accepted; the hand-off and `design_status` list what the plugin recognizes (the ledger's ids, the constraint ids, the coverage dimensions); an accepted verdict says which findings were downgraded or rejected, and why. The protocol names no file of the plugin | An agent that cannot tell how a rule is applied goes and reads the plugin's source, as a Referee did to learn how a constraint id is recognized |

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

Hard constraints and assumptions that are not requirements go in the run's
`02-constraints-assumptions.md`, each on a line that starts with its id (`- C-001: one region`,
`- A-001: traffic stays under 100 rps`). Findings cite them as `constraint_ref`, and
`/crucible status` lists the ids the plugin recognized. The file is optional: without ids in it,
a constraint reference is taken as given.

Ask for another requirement whenever you think of one: the Referee adds it while the loop runs,
each agent is told of it at its next turn, and the design is not accepted until a review has seen
it. A finished run is reopened first (`/crucible resume`).

A run whose state file cannot be read is listed as `damaged`, with the reason, and shown so in the
sidebar. The file is left as it is and nothing is written over it; move it aside to start a run
under that slug again.

A run can also **decompose**: once the root design is clean, the Architect splits it into subsystem
runs with namespaced requirements, traced back to the system's; the plugin runs them in dependency
order and the root then reviews their integration.

The sidebar shows every live design, its round and score, what needs you, and each subsystem.

A Referee with nobody at the console (`opencode run`, a script) cannot ask you. When a ruling is
pending it says which items wait and carries on with whatever does not depend on them; it never
assumes a ruling. Give your rulings up front, or in that session's next message.

## What the agents may do

Dispatched agents run unattended, so the plugin sets their boundaries:

- They write only inside their own run directory (and a per-run scratch directory under the system
  temp dir), and never the plugin's state.
- The Falsifier never edits the design; the Architect never edits the review log.
- Read-only git only; destructive and repository-changing commands are refused, as is `rm -rf .git`.
- A turn that goes silent past the inactivity window (default 10 minutes, longer while a tool runs)
  is aborted and retried once. A child session that has never completed a turn and twice ended one
without its tool call is replaced by a fresh session, once. Processes a turn leaves behind are
killed when it ends, as long as
they kept the environment the turn started them with; one that sheds it survives.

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
