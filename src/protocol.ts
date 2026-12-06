// The agent-facing operational contract, defined in code so it versions with the enforcement.
// Where a rule has a constant behind it, the text is built from that constant.
import { CONSTRAINTS_FILE, CONSTRAINT_FORMAT, DIMENSION_CATEGORIES, REQUIRED_DIMENSIONS } from "./core.ts"
import { SHELL_RUNS_KEPT } from "./server/state"

// Each coverage dimension with the finding categories it covers, where the names differ.
const DIMENSIONS_COVER = REQUIRED_DIMENSIONS.filter((d) => DIMENSION_CATEGORIES[d].join() !== d)
  .map((d) => `\`${d}\` covers \`${DIMENSION_CATEGORIES[d].join("`, `")}\` findings`)
  .join("; ")

export const PROTOCOL = `# Crucible Protocol

Operational contract for the Crucible adversarial design loop. The injected
\`architect\` and \`falsifier\` agents follow this document; the \`crucible\` Referee
runs the loop. The plugin enforces the process; agents act through the
\`design_*\` tools, which own all state. Agents must not write state files
directly.

**This is the whole contract.** Every rule the plugin enforces is stated in this
document, in a tool's description, in the hand-off (\`design_get_context\`) or
\`design_status\`, or in the refusal itself: a refused call says what was wrong and
what is accepted, and it changes nothing, so correct the call and make it again.
Never read the plugin's source code to find out how something is recognized or
checked. If a refusal does not tell you what would be accepted, that is a defect
of the plugin: say so (the Architect and Falsifier in their summary, the Referee
to the user) instead of digging for the answer.

## Roles

- **Architect** (generator): writes and revises the design artifacts and
  responds to open findings. Must attempt to refute each finding before
  accepting it ("falsify the falsifier").
- **Falsifier** (discriminator): attacks the design, records evidence, and
  submits a structured verdict. Never edits design artifacts.
- **Referee** (the \`crucible\` agent): bootstraps the run, dispatches agents,
  validates findings, tracks convergence and budgets, and stops the loop. Never
  designs or attacks.
- **User**: ground truth. Confirms the requirement ledger, can inject
  constraints, veto, adjudicate escalations, pause/resume, and stop.

## How it runs

The plugin keeps **one long-lived child session per role per run** (an
Architect session and a separate Falsifier session), created on the role's first
dispatch and reused for every later round via a session prompt. The Architect
session retains the design it wrote and the Falsifier session retains its prior
reviews, so they do not re-orient or re-read the workspace each round; the two
roles stay separate, so the Falsifier never sees the Architect's rationale.
Context growth is handled by compaction (the plugin's \`compacting\` hook injects
the run state).

Each agent gets its hand-off via \`design_get_context\` (recommended on every
turn; the full protocol read is only requested on the role's first dispatch),
does its work, then calls its terminal tool (\`design_respond\` for the Architect,
\`design_submit_verdict\` for the Falsifier) before ending its turn. The plugin
advances on session idle, with pending-attempt tracking, a watchdog, and a
single retry per dispatch. The watchdog measures **inactivity, not duration**:
any streamed output, tool call, status change, or permission event resets the
window (default 10 min, 30 min while a tool call runs; per-run \`watchdog_ms\` or plugin \`watchdogMs\`), so a long
but active turn is never interrupted for taking long. Only a turn that goes
silent past the window is aborted and retried once, then the run stops with
\`no_progress\` (\`stop_reason: watchdog_timeout\`). Child shell commands run without prompts under the \`guarded\` policy: directories outside the project are denied except the scratch directory, \`.env\` reads are denied, a command identical to one already run 3 times in the same turn is refused (a loop guard), and a blocklist refuses destructive, remote-affecting, and repository-changing git commands (including removal of \`.git\`). It is not a sandbox, so commit your work before a run. Processes an agent starts are killed when its turn ends; containers started with \`docker run\` or \`podman run\` are removed then too, so prefer \`--rm\`. Each run has its own scratch directory (given in the dispatch and as \`$CRUCIBLE_SCRATCH\`) for evidence scripts and data.

## Run layout

\`\`\`
docs/design/<slug>/
  00-brief.md            (plugin)
  01-requirements.md     (plugin, from the ledger)
  02-constraints-assumptions.md   (optional; see Constraints and assumptions)
  03-architecture.md
  04-decisions.md
  05-risks.md
  06-operability.md
  07-review-log.md       (Falsifier)
  08-open-issues.md      (plugin, on terminal)
  .crucible/
    state.json
    verdicts/round-<NN>.json
    responses/round-<NN>.json
    evidence/E-<NNN>.json
    refusals.jsonl       (plugin: every refused call, its own guards included)
    commands.jsonl       (plugin: every shell command an agent ran, with its exit status)
\`\`\`

Every shell command a dispatched agent runs is noted in \`commands.jsonl\`: the command, its
exit status, and whether that status is the check's own. No output is kept, and nothing gates on
it. When a turn ran commands whose exit status was not their own or whose output reported a
failure, the agent's next dispatch says so.

Create artifacts lazily. \`00-brief.md\` and \`01-requirements.md\` are the plugin's; the
Architect's design is expected to contain at least \`03-architecture.md\`, and every finding
must cite a design file that exists.

## Phases

\`eliciting → designing → (falsifying → responding)* → terminal\`

- \`eliciting\`: the Referee elicits requirements (\`design_add_requirement\`).
- \`designing\`: the Architect produces or revises the design.
- \`falsifying\`: the Falsifier reviews and submits a verdict.
- \`responding\`: the Architect responds to the verdict and produces the next
  revision; validation and convergence are computed immediately.
- Terminal: \`converged | accepted_with_reservations | budget_stopped |
  no_progress | blocked | stopped\`.

A separate boolean \`paused\` suspends dispatch without changing the phase. Tools
remain usable while paused; \`design_dispatch\` refuses until \`design_resume\`.
\`design_resume\` also reopens a run that was \`stopped\` by the user, restoring the
phase it was stopped from (recorded as \`stopped_from\`).

## Tools

The \`design_*\` tools are the only write path:

\`design_start\`, \`design_add_requirement\`, \`design_amend_requirement\`, \`design_confirm_requirements\`,
\`design_begin_round\`, \`design_record_evidence\`, \`design_record_decision\`,
\`design_submit_verdict\`, \`design_respond\`, \`design_dispatch\`, \`design_decompose\`,
\`design_decide\`, \`design_escalations\`, \`design_status\`, \`design_list\`,
\`design_get_context\`, \`design_protocol\`, \`design_pause\`, \`design_resume\`,
\`design_stop\`, \`design_config\`.

Agents load this document with the \`design_protocol\` tool on their first
dispatch; the running plugin serves it, so it always matches the rules in force.
Load it again whenever it is no longer in your context (after a compaction).

### Decomposition (large systems)

A run started with \`design_start({ decompose: true })\` is a **root**: it owns the
system ledger, the decomposition, and integration. After its own rounds stabilize
it enters the non-terminal hold \`awaiting_decomposition\`. The **Architect** writes
\`docs/design/<root>/decomposition.json\` as part of its design; the plugin
validates it (unique names/namespaces, acyclic \`depends_on\`, resolvable interface
endpoints, must/should requirements traced, known domains) and ingests it
automatically when \`decomposition_mode\` is \`auto\`, or holds it for the user to
confirm (the default \`confirm\`, presented by the Referee with the question tool).
\`design_decompose\` ingests the manifest (passing \`decomposition_json\`, or omitting
it to read the written file) and creates one **subsystem run** per entry.
Each subsystem is an ordinary run with \`parent_slug\`, a \`namespace\`, its own
budget and namespaced ids; the plugin dispatches ready subsystems in dependency
order. The accepted manifest is persisted as
\`docs/design/<root>/decomposition.json\` for auditability, and a subsystem
inherits the root's budget tier unless the manifest names a \`mode\`. The root's
integration hand-off includes \`subsystem_loose_ends\` (subsystems' unresolved and
accepted findings) so cross-subsystem gaps they left are not missed.

**Manifest rules.** \`version\` must be a positive integer; subsystem \`name\` and
\`namespace\` (an uppercase token, \`^[A-Z][A-Z0-9]*$\`) must be unique; each
requirement id must start with \`<namespace>-R-\`; \`depends_on\` must name sibling
subsystems and be acyclic; every subsystem \`requires\` token must be \`provides\`d
by a sibling and covered by an \`interfaces\` entry; \`domains\` must be known; and
traceability must cover every must/should system requirement. A subsystem
requirement's \`system_reqs\` may cite **only must/should system requirements** — a
could/wont id is rejected even though it exists in the ledger (traceability
entries may reference any system requirement). Cite the must/should requirement a
could/wont item actually serves instead.

**When validation runs.** Readiness is (re)computed when the Architect calls
\`design_respond\` (at the moment a decompose root's own gate goes clean), when
\`design_decompose\` reads the manifest, and on every \`design_status\` read while the
run holds in \`awaiting_decomposition\`. So editing \`decomposition.json\` and calling
\`design_status\` refreshes the reported \`ready\`/\`error\` state — no extra round is
needed to clear a stale error.

The root accepts only
when required children are \`converged\`/\`accepted_with_reservations\`; a required
child that terminates unaccepted makes the root terminal \`blocked\`. A root
finding carrying \`subsystem_ref\` blocks that child
(\`acceptance_blocked_by_parent\`). The root's Architect cannot edit subsystem documents, so its \`fix\` on a finding with \`subsystem_ref\` keeps it open and gating while the plugin reopens that subsystem with it; it closes when a later root review no longer raises it. Cross-run traceability links system and
subsystem requirements; uncovered must/should system requirements block root
acceptance. An **interface gate** additionally holds root acceptance while a
declared cross-subsystem interface is unsatisfiable or out of order: every
subsystem \`requires\` must be \`provides\`d by a sibling, each \`interfaces\` entry's
\`contract\` must be declared by both endpoints, and a subsystem that is accepted
must not depend on a required producer that is not yet accepted. Declare these in
\`decomposition.json\` (\`provides\`/\`requires\` on each subsystem and \`interfaces\`
entries) so a dependency a system requirement does not name — e.g. one subsystem
handing a typed value to another — is gated instead of silent. Pausing or
stopping a root applies to the whole effort (its subsystems are stopped too), and
a terminal root never restarts a subsystem. A plain run is unchanged.

## Bootstrap and elicitation

1. \`design_start\` creates the run directory and \`00-brief.md\`.
2. Seed the requirements through \`design_start\`'s \`requirements\` (ids follow the
   array's order), or add them with \`design_add_requirement\` (stable ids \`R-001\`,
   priority \`must | should | could | wont\`, acceptance criteria). Without an \`id\`,
   ids are assigned in the order the calls arrive, so add several one after
   another, not in parallel. The plugin writes \`01-requirements.md\` from the
   ledger, in id order.
3. If the user gave hard constraints or assumptions that are not requirements,
   write them to \`${CONSTRAINTS_FILE}\` in the run directory (\`design_dir\` in
   \`design_start\`'s result), each under an id (next section). Skip the file when
   there are none.
4. Present the ledger and ask the user to confirm. Do not dispatch the loop
   until confirmed.
5. \`design_confirm_requirements\` freezes the ledger and moves to \`designing\`.
6. \`design_dispatch\` starts the loop; the Architect first produces revision
   \`v1\`, then round 1 reviews it.

## Constraints and assumptions

\`${CONSTRAINTS_FILE}\` is optional. It holds what bounds the design without
being a requirement: the user's hard constraints (platform, budget, compliance,
what must not change) and the assumptions the design rests on. The Referee writes
the user's constraints before the ledger is confirmed; the Architect may add
assumptions as it designs; the Falsifier never edits it.

A finding cites one with \`constraint_ref\`, instead of or next to
\`requirement_ids\`. ${CONSTRAINT_FORMAT}
An id that only appears inside a sentence is mentioned, not defined.

How a \`constraint_ref\` is checked:

- The file is absent, or defines no id: there is nothing to check against, and
  the reference is taken as given.
- Otherwise every id the reference names must stand in the file, exactly
  (\`C-1\` is not \`C-10\`), and a reference that names no id must quote the file's
  own words (case and line breaks aside).
- A subsystem's finding may also cite its root's constraints.

The ids the plugin recognizes right now are listed as \`constraints.ids\` in the
hand-off, in \`design_status\` and in \`design_start\`'s result, so whoever writes the
file can see what it defined; a refused citation lists them too.

## Severity and categories

- \`blocker\`: design is wrong, unsafe, or violates a must-have requirement.
- \`major\`: significant gap, contradiction, or credible risk scenario.
- \`minor\`: improvement; goes to \`08-open-issues.md\`.
- Categories: \`requirement_gap | contradiction | ambiguity | reliability |
  security | scale | cost | operability | data | evolvability | other\`.

Only validated \`blocker\`/\`major\` findings gate convergence.

## Evidence taxonomy

Every finding carries \`evidence.class\` and \`evidence.verification\`:

- \`executable\` — a command, benchmark, typecheck, or generated scenario.
- \`authoritative\` — a checkable citation.
- \`model_checked\` — a formal model-check or exhaustive case walk.
- \`structured_argument\` — a reasoned scenario with concrete failure conditions.
- \`belief\` — an opinion; visible but never binding.

\`verification\` is one of \`hypothesis | supported | verified | disputed\`.

Record evidence with \`design_record_evidence\` (class, command, output,
exit_code) before citing it, and put the returned id in the finding as
\`evidence.artifact_id\`. An \`executable\` or \`model_checked\` finding without a
recorded artifact is **downgraded to \`hypothesis\`** and will not gate
convergence. Evidence of class \`executable\` or \`model_checked\` recorded by a dispatched agent is
taken from a bash command that agent actually ran in the current turn: run it
with the shell tool, then call \`design_record_evidence\` with the same
\`command\`, character for character (or omit \`command\` to record the command run
last). The plugin keeps a turn's last ${SHELL_RUNS_KEPT} commands, so record a check right after
running it. The plugin records the captured output and exit code and ignores
typed-in ones; and such a claim cannot cite an \`authoritative\` record, which is typed in by
its recorder. Run the check on its own: not piped into another command, not inside a command
substitution or a shell script, not followed by anything on a new line or before a status print
that \`;\` or \`||\` separates from it, since each of those replaces or discards its exit code. A
captured command that printed nothing and exited non-zero (a
grep with no match) records exactly that: absence is evidence. Records of the
other classes, and anything recorded by the Referee or the user, carry the text
you supply. Each record also carries the workspace
\`commit\`, \`base_commit\`, branch and dirty state, an exact \`tag\` when the clean
commit is tagged (otherwise the \`working-tree\` marker), the command's
\`script_digest\`/\`script_path\` when it names a script, the tool
\`environment\`, and the role that recorded it.
A finding may not cite an artifact the Architect recorded itself (self-attestation),
and a binding finding must cite an artifact recorded in the current round: stale or
self-recorded evidence is downgraded to \`hypothesis\`, so the Falsifier records its
own against the revision it reviewed. **Write the check on its own**: the plugin
records the exit code itself, so no trailing \`; echo done\`, \`|| true\`, \`|| :\`,
\`; true\`, \`|| echo\`, \`; exit 0\`, and do not pipe a check into another command
(\`cargo test | tail\` records tail's status); piping a read-only inspection (cat, ls,
grep, rg, sed, head, tail, git, …) through another is fine. A command that masks the
exit status, or an exit-0 output that reports a failure, is recorded but marked
\`suspect\` (the response gives the reason and a hint) and cannot back a binding
finding. A trailing status print (\`; echo "exit=$?"\`) is read back: the status it
prints becomes the record's exit code (not after a pipe, where it reports the
pipe's last stage). Only
\`verified\` strong-class evidence is binding; \`supported\` is visible but does
not gate. A finding with no \`requirement_ids\`/\`constraint_ref\` or no
\`artifact_ref\` is rejected as noise, and a citation must be real: every cited
requirement id must exist in the run's ledger (a subsystem may also cite its
parent's); a \`constraint_ref\` must resolve against \`${CONSTRAINTS_FILE}\`
(see Constraints and assumptions); and \`artifact_ref\`
must name a file that exists (\`03-architecture.md#section\`; \`§2\`, several files
joined by \`;\`, and files without an extension are fine). A \`subsystem_ref\` must
name a subsystem of the run. A verdict citing anything else is refused with the
reason.

## Verdict schema (Falsifier)

\`\`\`json
{
  "round": 1,
  "design_revision": "v1",
  "verdict": "changes_required | accepted_with_reservations | accepted",
  "summary": "one paragraph",
  "findings": [
    {
      "id": "F-001",
      "severity": "blocker | major | minor",
      "category": "requirement_gap | contradiction | ambiguity | reliability | security | scale | cost | operability | data | evolvability | other",
      "claim": "concrete assertion",
      "counterexample": "scenario under which the design fails",
      "evidence": {
        "class": "executable | authoritative | model_checked | structured_argument | belief",
        "artifact_id": "E-001",
        "detail": "command/output/citation/argument",
        "verification": "hypothesis | supported | verified | disputed"
      },
      "requirement_ids": ["R-001"],
      "constraint_ref": "C-003",
      "artifact_ref": "03-architecture.md#section",
      "suggested_direction": "optional",
      "subsystem_ref": "optional, on a decompose root: the name or namespace of the subsystem that must change (the hand-off's subsystems)",
      "action": "open | needs_adjudication"
    }
  ],
  "coverage": {
    "dimensions": ["requirements", "security", "scale", "cost", "operability", "failure", "data", "evolvability"],
    "examined": ["requirements"],
    "gaps": ["security"]
  },
  "no_new_falsifiable_claim": false
}
\`\`\`

Submit it with \`design_submit_verdict\` (\`verdict_json\`); the plugin persists it
to \`.crucible/verdicts/round-<NN>.json\`. One verdict per round: a later submit in
the same round returns \`already\` and is ignored. Record every check before you submit, and
end your turn once it is accepted: work done after it counts for nothing. \`round\` and
\`design_revision\` are checked; \`verdict\`, \`summary\`, \`coverage.dimensions\` and
\`coverage.gaps\` are yours to state and are not validated (the plugin computes the
gaps from \`coverage.examined\`). \`coverage.examined\` may name only the
dimensions in the schema above (${REQUIRED_DIMENSIONS.join(", ")}); a finding category is not a dimension
(${DIMENSIONS_COVER}), and any other name is refused. A refused verdict
lists every problem at once, each with what is accepted. An accepted one returns
\`notes\`: an entry, with the reason, for each finding the plugin downgraded to a
hypothesis, rejected as noise, or made advisory. \`design_record_evidence\` is refused
before a run is confirmed or after it is terminal. Append a short human summary plus the
findings to \`07-review-log.md\`.

## Response schema (Architect)

\`\`\`json
{
  "round": 1,
  "design_revision": "v2",
  "responses": [
    {
      "finding_id": "F-001",
      "disposition": "fix | rebut | accept_risk | simplify | wont_fix",
      "rationale": "why, referencing the artifact change",
      "artifact_change": "03-architecture.md#section",
      "refutation_evidence": {
        "class": "executable | authoritative | model_checked | structured_argument",
        "verification": "verified",
        "artifact_id": "E-002 (required for executable/model_checked: a check you recorded this round)",
        "detail": "..."
      }
    }
  ],
  "decisions": [
    { "id": "D-004", "decision": "...", "rationale": "...", "alternatives": ["..."], "supersedes": "D-001" }
  ]
}
\`\`\`

Submit it with \`design_respond\` (\`response_json\`). The initial call (round 0,
revision \`v0\`) produces \`v1\` with no findings.

**Nothing gates unanswered.** A response that leaves a gating blocker/major the
Architect has never answered without a disposition is refused, naming it: a finding
the Architect ignores must not leave the board merely because the Falsifier stopped
re-raising it. A finding already answered (which then awaits the user's ruling) or
already ruled on needs no new answer. A rebuttal's evidence is held to a finding's
rules: an executable/model-checked refutation must cite an artifact recorded this
turn.

## Validation ladder (enforced by the plugin)

Findings are classified in this order; the first match wins.

1. Missing requirement/constraint citation or \`artifact_ref\` → \`rejected_noise\`.
2. A category owned by an unowned domain on a domain-scoped run → \`advisory\`
   (visible, does not gate).
3. A \`fix\` disposition → \`resolved\`.
4. A \`rebut\` with verified strong refutation evidence → \`resolved\`; otherwise
   \`needs_adjudication\`. Executable/model_checked refutation evidence must cite a
   recorded artifact (\`refutation_evidence.artifact_id\`, from
   \`design_record_evidence\`), as for findings; \`design_respond\` rejects a
   rebuttal claiming verified executable/model_checked evidence without one.
5. \`accept_risk\` / \`wont_fix\` (justified deliberate non-fix) →
   \`accepted_risk\` when the finding is not a verified (binding) blocker/major;
   on a binding blocker/major → \`needs_adjudication\` (contested): it keeps
   gating and goes to the user, who ratifies it ("Accept the risk") or reopens it.
6. \`simplify\` (addressed by removing or reducing mechanism) → \`resolved\`.
7. \`disputed\`, or \`action: "needs_adjudication"\` → \`needs_adjudication\`
   (a Falsifier-requested ruling stays \`needs_adjudication\` whatever the Architect answers; it gates when verified and a blocker/major. Disputed ones don't gate, see escalations below).
8. Strong class (\`executable\`/\`authoritative\`/\`model_checked\`) **and**
   \`verification: "verified"\` → \`binding\`.
9. Strong class but only \`supported\` → \`supported\` (visible, does not gate).
10. Otherwise → \`plausible\` (visible, does not gate).

Every finding ends as one of these; the plugin never silently drops one.

## Requirement ledger rules

- The ledger is the source of truth but is **amendable**.
- A ruling that changes what a requirement says should be followed by \`design_amend_requirement\`, which bumps the version and keeps the old text in its history.
- The Referee may add a requirement in any phase of a live run (\`design_add_requirement\`). One that joins the ledger after confirmation carries \`added\` (the round it arrived in and the ledger version). An agent whose turn is in flight may not have it, so the next dispatch of each role names it: the Architect's next revision must meet it, and the Falsifier checks the design against it. A design is never accepted in the round such a requirement arrived in: the acceptance waits for a verification pass (below). A terminal run takes no requirement until \`design_resume\` reopens it.
- The Falsifier may cite existing IDs and may file \`requirement_gap\` findings,
  which are put to the user after the Architect's answer unless that answer
  settles them. List pending escalations with \`design_escalations\`
  and ratify one with \`design_decide\` (it locates the finding across the effort,
  root or subsystem).
- A blocker/major in \`needs_adjudication\` that is contested, Falsifier-requested
  (\`action: "needs_adjudication"\`), or \`disputed\` is escalated to the user and
  HELD on the board across rounds until the user decides, even if the Falsifier
  does not re-raise it; contested ones keep gating convergence until decided.
  Falsifier-requested rulings are recorded at verdict time and put to the user
  after the Architect answers, so "Ratify as resolved" can consider its proposal.
  Re-raising a held finding under its id must be at least as strong as what it
  replaces (a renewed request for adjudication, or verified evidence recorded
  this round); a weaker re-raise is refused, since it would drop the hold.
  The Architect's answer to one (even \`fix\`) is only a proposal, so it stays
  \`needs_adjudication\` until the user rules; a verified one gates until then. The
  loop does not pause for it, and the Architect may still answer a held finding
  by its id in a later round. User rulings: "Ratify as resolved" accepts the
  Architect's proposal; "Accept the risk" accepts the risk; "Reopen" means the
  finding stands: it becomes an ordinary verified finding that the Architect must
  answer (a \`fix\` then resolves it). A ruling re-scores the last scored round: a run
  that is between rounds, \`budget_stopped\`, or \`no_progress\` only because of that
  finding finishes as \`converged\` / \`accepted_with_reservations\` if it now
  qualifies.
- A ruling on a finding the Architect has already settled (resolved or accepted
  as a risk) is a no-op; reopening it is still allowed.
- An escalation is surfaced as a **question dialog**: a finding escalation is put
  to the user after the Architect answers its round (its answer can settle it),
  a guard notice when it is raised, and pending ones again after a restart. The
  plugin prompts the Referee, which MUST call the
  \`question\` tool with per-item choices ("Ratify as resolved" / "Accept the
  risk" / "Reopen" / "Leave for now") and then call \`design_decide\` for the
  chosen action — describing the choices in text is not sufficient. A subsystem
  escalation is raised through its root's session.
- The ledger is frozen only after explicit user confirmation; later additions and
  amendments bump \`version\`.

## Decision ledger rules

- Record decisions with \`design_record_decision\` (or a \`decisions\` array in the
  response). Extra ids (\`D-###\`) are assigned automatically. Every entry needs
  its \`decision\` text, and a \`supersedes\` must name a recorded decision (or one
  given an \`id\` in the same array): an entry that has neither is refused, not
  skipped.
- Recording with an id that already exists updates that entry in place (idempotent
  by id), so a decision may be amended after it was first recorded.
- To reverse a settled decision, record a new one with \`supersedes\` set to the
  target id: the target is marked \`superseded\` and each decision records
  \`supersede_count\`. This may be done from \`design_record_decision\` or from a
  \`decisions\` array in \`design_respond\`, and after the fact (you need not have
  named the target when the replacement was first written) — for example, to make
  a new \`D-025\` formally supersede an earlier \`D-015\`.
- More than 2 supersedes on one decision sets an escalation for the user.

The hand-off lists the evidence of the current round and the previous one, with
the command behind each id: the Architect can re-run the checks behind the
findings it answers, the Falsifier can re-check a rebuttal.

## Coverage-over-testability

The plugin maintains a coverage matrix across the dimensions in the verdict
schema (the hand-off's \`coverage.required\` lists the ones this run must cover), counting those examined in the last \`k\` rounds (since integration began,
for decompose roots), not ever. The Falsifier lists in \`coverage.examined\` what
it examined this round. Convergence requires a complete matrix regardless of which dimensions
are easy to test. Argument-class findings stay visible even when they cannot be
verified.

## Convergence and budgets

Converged when all hold:

- zero binding blockers;
- binding majors ≤ \`majors_threshold\` (default 0);
- no new validated blocker/major in the last \`k\` rounds (default 2; verified findings put to the user count);
- coverage matrix complete;
- the design is within the spec-size budget (\`max_spec_lines\`, per mode);
- the Falsifier self-certifies \`no_new_falsifiable_claim\` for the round.

**Minimality.** The Architect prefers the smallest change, reuses existing code
and decisions, and must not add mechanism no requirement demands; a finding that
asks for disproportionate complexity should be \`simplify\`d or \`wont_fix\`ed
rather than satisfied with more machinery. The Falsifier must weigh a finding's
value against the complexity of fixing it, and the spec-size budget
(\`fast\` 400, \`standard\` 1500, \`deep\` 4000, \`exhaustive\` 8000 lines) gates
convergence — an over-budget design cannot converge or be accepted, so the loop
must shrink it. The budget counts the lines of every Markdown file in the run
directory, subdirectories included, except \`07-review-log.md\` and
\`08-open-issues.md\`: the brief and the requirements count, and so does any extra
\`.md\` the Architect adds. The hand-off's \`spec\` gives the count as the files
stand and the budget; \`design_respond\` returns it for the new revision.

\`accepted_with_reservations\` when nothing gates (zero binding blockers, majors
within threshold, coverage complete) and the critic has settled to one new
validated finding per round for \`k\` consecutive rounds (diminishing returns), or
when the board is clean at the round budget. This is the healthy adversarial
case: the Architect resolves every finding, yet the Falsifier keeps finding one
more. It is a distinct, honest terminal rather than a false \`converged\`.
Requiring the count to settle at one (rather than merely "at most one", which a
zero-finding round would also satisfy) avoids accepting during early
exploration, and leaves a run that has gone quiet to converge instead. A run also ends \`accepted_with_reservations\` when the last \`k\` rounds found only minors (no blocker or major findings), and those minors become the reservations; quiet rounds with no findings still wait for the Falsifier's self-certification.

**Verification pass.** When an acceptance (\`converged\` or \`accepted_with_reservations\`), or a decompose root's entry into \`awaiting_decomposition\`, would rest on something no Falsifier has attacked, the plugin first runs one more Falsifier round (even past the round budget). Two things call for it: blocker/major findings that the Architect closed in that same round with \`fix\` or \`simplify\`, and a requirement added to the ledger after that round began. The dispatch lists both. The Falsifier re-raises any fix that does not hold, by its same id with evidence recorded this round, and raises a finding citing a new requirement wherever the design does not meet it. If the board is clean after that verdict (no gating blocker, majors within the threshold, coverage complete), the acceptance stands (or the decomposition hold opens) without another Architect turn; a requirement added during the pass itself asks for one more. Otherwise the run continues as a normal round if it is within budget, or ends \`budget_stopped\` (\`stop_reason: fix_not_verified\`, or \`late_requirement_open\` when the pass was run for a requirement alone).

Budget tiers (\`mode\`), all using one reused child session per role:

- \`fast\` (default): max 3 rounds, 400 lines of design.
- \`standard\`: max 8 rounds, 1500 lines.
- \`deep\`: max 15 rounds, 4000 lines.
- \`exhaustive\`: max 40 rounds, 8000 lines, k 3, m 3.

\`strict\` disallows \`accepted_with_reservations\`: only \`converged\` is an acceptance.

Terminal states: \`converged\`; \`accepted_with_reservations\`; \`budget_stopped\`
(best revision plus residual findings and an explicit "not fully converged"
status); \`no_progress\` (\`stop_reason\` says which: the gating findings raised in
each round that the Architect left **unresolved** did not decrease over \`m=2\`
rounds, findings held over for the user not counting; or the loop itself could
not continue: a dispatch that stalled, failed, errored, or went silent past the
inactivity window). Resuming returns to the phase a run was interrupted in; \`stopped\` (user). On
terminal the plugin writes \`08-open-issues.md\` (its "Accepted risks" lists accepted
risks from every round, and who accepted them), updates the session title, and
raises a toast.

\`design_resume\` reopens any terminal run at the phase it stopped from (user
stops and interrupted dispatches record \`stopped_from\`; a budget or convergence
outcome continues into a fresh round).

## Hard rules

- A dispatched agent may call only its own role's tools on its own run (the
  hand-off and status of another run are refused too); the Referee owns rounds,
  dispatch, decomposition, adjudication, lifecycle, and configuration. The edit
  tool never writes \`.crucible/\` state, the Falsifier edits no design document
  (it writes \`07-review-log.md\`, and scripts in the run's scratch directory),
  and the Architect never edits the brief, requirements, review log, or open
  issues.
- Dispatched agents (the Architect and Falsifier) write files only inside their own run directory (the working directory in their dispatch); scratch files go in the run's scratch directory (\`scratch_dir\` in the hand-off, \`$CRUCIBLE_SCRATCH\` in the shell). The plugin refuses edits anywhere else in the project.
- Dispatched agents may use only read-only git (status, log, diff, show, blame,
  grep, …), and a read-only subcommand made to run a program or write a file
  (\`git grep --open-files-in-pager\`, \`--output\`, a \`-c\` setting that executes)
  is refused as well. A blocklist refuses destructive commands. This is a guard,
  not a sandbox: a shell command can still change other files (\`rm -rf src\`,
  \`cargo fmt\`, \`sed -i\`), which is why the user commits before a run. The
  \`allow\` shell policy opens directories, not the blocklist.
- The Referee never fabricates agent output; it reads the actual tools and
  files.
- The Falsifier never edits design artifacts; the Architect never edits the
  review log, verdicts, or state.
- Every finding cites a requirement id or constraint and an artifact section;
  uncited findings are rejected as noise.
- New findings are numbered from \`next_finding_id\` in the hand-off
  (\`design_get_context\`). Keeping an old id means re-raising that same finding;
  the plugin rejects a verdict that reuses the id of a resolved finding unless it
  cites evidence recorded this round.
- The loop must be stoppable by the user at any time.
`
