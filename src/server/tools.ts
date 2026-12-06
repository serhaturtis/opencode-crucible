// The design_* tools: the only write path to run state.

import * as fs from "node:fs/promises"
import * as path from "node:path"
import { z } from "zod"
import { CONSTRAINTS_FILE, CONSTRAINT_FORMAT, REQUIRED_DIMENSIONS, acknowledgeEscalation, addEscalation, adjudicationWhy, applyValidation, assertPhase, awaitsUser, beginRound, boardClean, budgetsFor, childSlug, commandTraceSummary, constraintIds, digest, downgradeUnbackedEvidence, evidenceProblem, handoff, interfaceGaps, isFindingEscalation, newState, nextId, nextRevision, normalizeSlug, nowIso, pipesACheck, presetBudgets, recentlyExamined, recordRound, recoverExit, refreshCoverage, refusalSummary, removeEscalation, reopenStatus, rescore, resetProgressCounters, responseProblems, settleVerification, slugify, summarize, traceabilityGaps, unreviewedRequirements, unverifiedFixes, upsertDecisions, verdictNotes, verdictProblems, withdrawStaleEscalations } from "../core.ts"
import { buildChildren, holdForDecomposition, ingestDecomposition, mergeRootTraceability, propagateBlocks, readDecompositionManifest, refreshDecomposition, rootLooseEnds, validateDecomposition, waitingOn } from "./decomposition"
import { assertCaller, callerRun, environmentInfo, gitState, lockedState, scriptInfo } from "./evidence"
import { runScratch } from "./guards"
import { designDir, relDesignDir } from "../paths.ts"
import { PROTOCOL } from "../protocol"
import { finalizeTerminal, notifyEscalations, pendingEscalations, statusOf, toastProgress, writeOpenIssues } from "./reporting"
import { abortSessions, advance, afterRunChange, isInheritModel, parseModelRef, pumpChildren, syncSessionPolicies } from "./scheduler"
import { GATE_SEVERITIES, TERMINAL, isAcceptedTerminal, isSettled } from "../shared.ts"
import { SHELL_RUNS_KEPT, effectiveShellPolicy, effectiveWatchdogMs, lockKey, shellRuns, watchdogs, withLock } from "./state"
import { artifactRefResolves, bindSession, boundRunsIn, constraintsDoc, lookupSlugs, readCommands, readRefusals, readState, requireState, resolveSlug, saveState, specSize, stateDamage, worktreeSlugs, writeJsonAtomic, writeRequirements } from "./store"

// Tool definitions stay plain `{ description, args, execute }`; the V2 setup registers them
// through the tool transform (args convert to JSON Schema there). `execute` receives the parsed
// arguments, so it and the registered input schema derive from the same zod shape.
type ToolDefinition<Shape extends z.ZodRawShape> = {
  description: string
  args: Shape
  execute: (args: z.output<z.ZodObject<Shape>>, ctx: { directory: string; sessionID?: string }) => Promise<string>
}

const tool = <Shape extends z.ZodRawShape>(definition: ToolDefinition<Shape>) => definition

// Configuration knobs shared by design_start and design_config (chosen per run).
const CONFIG_ARGS = {
  preset: z.enum(["fast", "standard", "deep", "exhaustive"]).optional().describe("Effort preset."),
  mode: z.enum(["fast", "standard", "deep"]).optional().describe("Budget mode (alias of preset)."),
  max_rounds: z.number().int().positive().optional().describe("Round budget (for a decompose root, per phase: before and after decomposition)."),
  max_spec_lines: z.number().int().positive().optional().describe("Design spec-size budget in lines."),
  k: z.number().int().positive().optional().describe("Clean rounds required for convergence."),
  m: z.number().int().positive().optional().describe("Rounds of no gate decrease before no_progress."),
  majors_threshold: z.number().int().min(0).optional().describe("Validated majors allowed at acceptance."),
  max_parallel: z.number().int().positive().optional().describe("Max concurrent subsystems (decompose)."),
  watchdog_ms: z.number().int().positive().optional().describe("Inactivity window for a dispatched agent turn, in ms (default 600000; at least 30 min while a tool call runs): a turn is retried only after this much silence, never for taking long."),
  architect_model: z.string().optional().describe('provider/model for the Architect ("inherit" clears the override).'),
  falsifier_model: z.string().optional().describe('provider/model for the Falsifier ("inherit" clears the override).'),
  shell_policy: z.enum(["guarded", "allow", "ask"]).optional().describe("Child-agent shell policy: guarded (no prompts; outside directories denied except the scratch dir; repeated calls and .env reads denied; a blocklist refuses destructive, remote-affecting, and repository-changing git commands; not a sandbox, so commit first), ask (opencode prompts the user), allow (like guarded, but outside directories allowed)."),
  strict: z.boolean().optional().describe("Disallow accepted_with_reservations (converged only)."),
  decompose: z.boolean().optional().describe("Make this a root run that decomposes into subsystems."),
  decomposition: z.enum(["auto", "confirm"]).optional().describe("When the Architect writes decomposition.json: confirm (ask the user) or auto (ingest without asking)."),
  domains: z.array(z.string()).optional().describe(`Restrict coverage/gating to these dimensions (${REQUIRED_DIMENSIONS.join("|")}); any other name is ignored, with a warning.`),
}

// Validate then apply the configuration arguments; nothing is applied when there are problems.
function applyConfig(state: any, args: any) {
  const problems: string[] = []
  const warnings: string[] = []
  for (const role of ["architect", "falsifier"]) {
    const ref = args[`${role}_model`]
    if (ref != null && !isInheritModel(ref) && !parseModelRef(ref)) problems.push(`${role}_model '${ref}' must be "provider/model" (or "inherit" to clear it)`)
  }
  if (args.decompose === true && state.parent_slug) problems.push("a subsystem run cannot decompose")
  if (args.decompose === false && (state.subsystems || []).length) problems.push("this run already has subsystems; decompose cannot be turned off")
  if (problems.length) return { problems, warnings }

  state.models = state.models || {}
  if (args.preset) {
    state.preset = args.preset
    state.budgets = presetBudgets(args.preset)
  } else if (args.mode) {
    state.preset = args.mode
    state.budgets = budgetsFor(args.mode)
  }
  if (args.max_rounds) state.budgets.max_rounds = args.max_rounds
  if (args.max_spec_lines) state.budgets.max_spec_lines = args.max_spec_lines
  if (args.k) state.budgets.k = args.k
  if (args.m) state.budgets.m = args.m
  if (args.majors_threshold != null) state.budgets.majors_threshold = args.majors_threshold
  if (args.max_parallel) state.max_parallel = args.max_parallel
  if (args.watchdog_ms) state.watchdog_ms = args.watchdog_ms
  if (args.decompose != null) state.decompose = args.decompose
  if (args.decomposition) state.decomposition_mode = args.decomposition
  if (args.domains) {
    const valid = new Set(REQUIRED_DIMENSIONS)
    const dropped = args.domains.filter((d: string) => !valid.has(d))
    state.domains = args.domains.filter((d: string) => valid.has(d))
    if (dropped.length) warnings.push(`unknown domains ignored: ${dropped.join(", ")} (the dimensions are ${REQUIRED_DIMENSIONS.join("|")})${state.domains.length ? "" : "; coverage spans all dimensions"}`)
    // Coverage gaps are measured against the (new) domains.
    refreshCoverage(state)
  }
  for (const role of ["architect", "falsifier"]) {
    const ref = args[`${role}_model`]
    if (ref == null) continue
    if (isInheritModel(ref)) delete state.models[role]
    else state.models[role] = String(ref).trim()
  }
  if (args.shell_policy) state.shellPolicy = args.shell_policy
  if (args.strict === true) state.allowAccepted = false
  if (args.strict === false) state.allowAccepted = true
  return { problems, warnings }
}

function seedRequirements(state: any, reqs: any[]) {
  const prefix = state.namespace ? `${state.namespace}-R-` : "R-"
  for (const r of reqs || []) {
    if (!r?.text) continue
    state.requirements.items.push({
      id: nextId(state, prefix, state.requirements.items),
      text: r.text,
      priority: r.priority || "must",
      acceptance: r.acceptance || "",
      status: "open",
    })
  }
}

function configOf(state: any, dir: string) {
  return {
    preset: state.preset || state.budgets?.mode || "fast",
    budgets: state.budgets,
    decompose: state.decompose === true,
    decomposition: state.decomposition_mode || "confirm",
    domains: state.domains || [],
    max_parallel: state.max_parallel ?? null,
    watchdog_ms: state.watchdog_ms ?? effectiveWatchdogMs(state, dir),
    models: state.models || {},
    shellPolicy: effectiveShellPolicy(state, dir),
    strict: state.allowAccepted === false,
  }
}

// What the run's constraints document defines right now, as design_start and design_status report
// it: where the file is, the ids the plugin recognizes in it, and how to write one while there are
// none. Someone who has just written the file reads here what the plugin made of it, instead of
// reading the plugin.
async function constraintsOf(dir: string, state: any) {
  const ids = constraintIds(await constraintsDoc(dir, state.slug, state.parent_slug))
  return { file: `${relDesignDir(dir, state.slug)}/${CONSTRAINTS_FILE}`, ids, ...(ids.length ? {} : { format: CONSTRAINT_FORMAT }) }
}

const REFEREE_ONLY: string[] = []

const DESIGN_START = tool({
  description: "Start a Crucible adversarial design run. Creates the run directory, writes the brief, and opens the requirement ledger. Run settings are per-run.",
  args: {
    system: z.string().describe("Short name of the system to design."),
    brief: z.string().describe("The system brief: problem, goals, non-goals, stakeholders, scope boundary."),
    slug: z.string().optional().describe("Run slug; derived from the system name if omitted."),
    requirements: z
      .array(
        z.object({
          text: z.string(),
          priority: z.enum(["must", "should", "could", "wont"]).optional(),
          acceptance: z.string().optional(),
        }),
      )
      .optional()
      .describe("Optional seeded requirement ledger (e.g. a must-only seed drafted from the brief)."),
    ...CONFIG_ARGS,
  },
  async execute(args, ctx) {
    await assertCaller(ctx.directory, ctx.sessionID, "design_start", REFEREE_ONLY)
    if (!String(args.brief || "").trim()) return JSON.stringify({ ok: false, error: "A non-empty brief is required." }, null, 2)
    const slug = args.slug ? slugify(args.slug) : slugify(args.system)
    return withLock(lockKey(ctx.directory, "@effort:" + slug), async () => {
      const existing = await readState(ctx.directory, slug)
      if (existing) return JSON.stringify({ ok: false, error: `Run '${slug}' already exists.`, status: statusOf(existing) }, null, 2)
      // A damaged state file is never written over: it may still be recovered by hand.
      const damage = await stateDamage(ctx.directory, slug)
      if (damage) return JSON.stringify({ ok: false, error: `A damaged state file is at ${damage.file} (${damage.reason}). It was left as it is; move it aside to start a run under this slug.` }, null, 2)
      const state = newState(slug, args.system, ctx.sessionID, args.preset || args.mode)
      const { problems, warnings } = applyConfig(state, args)
      if (problems.length) return JSON.stringify({ ok: false, error: problems[0], problems }, null, 2)
      seedRequirements(state, args.requirements || [])
      const dir = designDir(ctx.directory, slug)
      await fs.mkdir(path.join(dir, ".crucible", "verdicts"), { recursive: true })
      await fs.mkdir(path.join(dir, ".crucible", "responses"), { recursive: true })
      await fs.mkdir(path.join(dir, ".crucible", "evidence"), { recursive: true })
      await fs.writeFile(path.join(dir, "00-brief.md"), `# Brief: ${args.system}\n\n${args.brief}\n`)
      await writeRequirements(ctx.directory, state)
      await saveState(ctx.directory, state)
      await bindSession(ctx.directory, ctx.sessionID, slug)
      const others = (await boundRunsIn(ctx.directory, ctx.sessionID)).filter((r: any) => r.slug !== slug)
      const active: string[] = []
      for (const r of others) {
        const st = await readState(ctx.directory, r.slug)
        if (st && !TERMINAL.has(st.phase)) active.push(r.slug)
      }
      const warning = active.length
        ? `Other active runs in this session: ${active.join(", ")}. Pass an explicit slug to address them.`
        : undefined
      return JSON.stringify(
        {
          ok: true,
          warning,
          warnings: warnings.length ? warnings : undefined,
          design_dir: relDesignDir(ctx.directory, slug),
          // Optional, and the Referee's to write before the ledger is confirmed.
          constraints: await constraintsOf(ctx.directory, state),
          config: configOf(state, ctx.directory),
          status: statusOf(state),
        },
        null,
        2,
      )
    })
  },
})

const DESIGN_CONFIG = tool({
  description: "Show (and optionally update) a run's configuration: preset, budgets, models, shell policy, strictness, decomposition. Non-terminal runs only for updates.",
  args: { slug: z.string().optional(), ...CONFIG_ARGS },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        const updates = Object.keys(CONFIG_ARGS).some((k) => (args as any)[k] != null)
        if (!updates) return JSON.stringify({ ok: true, updated: false, config: configOf(state, ctx.directory) }, null, 2)
        if (TERMINAL.has(state.phase)) return JSON.stringify({ ok: false, error: `Run is terminal (${state.phase}); configuration is frozen.`, config: configOf(state, ctx.directory) }, null, 2)
        const { problems, warnings } = applyConfig(state, args)
        if (problems.length) return JSON.stringify({ ok: false, error: problems[0], problems, config: configOf(state, ctx.directory) }, null, 2)
        // A new inactivity window applies to the turn already in flight.
        const live = state.dispatch?.child_session_id ? watchdogs.get(state.dispatch.child_session_id) : null
        if (live && args.watchdog_ms) live.timeout = effectiveWatchdogMs(state, ctx.directory)
        // So does a new shell policy: the agents' sessions take its rules now, not at their next dispatch.
        if (args.shell_policy) await syncSessionPolicies(ctx.directory, state)
        await saveState(ctx.directory, state)
        // A larger parallelism cap can start waiting subsystems now.
        if (args.max_parallel && (state.subsystems || []).length) await pumpChildren(ctx.directory, slug)
        const after = (await readState(ctx.directory, slug)) || state
        return JSON.stringify({ ok: true, updated: true, warnings: warnings.length ? warnings : undefined, config: configOf(after, ctx.directory) }, null, 2)
      },
      { tool: "design_config", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_ADD_REQUIREMENT = tool({
  description:
    "Add a requirement to the run's requirement ledger, in any phase of a live run. After confirmation the ledger version is bumped and it stays frozen; a requirement that arrives while a round is in flight is given to each agent at its next turn, and holds an acceptance until a Falsifier round that began after it has passed (the result's `note` says so). Without `id`, ids are assigned in the order the calls arrive: to add several in a chosen order, call one after another (not in parallel) or pass `id`. The ledger is kept in id order.",
  args: {
    slug: z.string().optional(),
    text: z.string().describe("Requirement statement."),
    priority: z.enum(["must", "should", "could", "wont"]).describe("MoSCoW priority."),
    acceptance: z.string().optional().describe("Acceptance criteria."),
    id: z.string().optional().describe("Stable id (R-###, or <NS>-R-### on a subsystem); auto-assigned if omitted."),
    system_reqs: z.array(z.string()).optional().describe("Root must/should requirement ids this item satisfies (subsystem runs only)."),
  },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        // Legal in any live phase, as an amendment is: the user asks for a requirement when they think
        // of it, and a round is nearly always in flight. What keeps the gate honest is not the phase
        // but the hold below: a requirement that arrives after a round began is marked with it.
        if (TERMINAL.has(state.phase)) {
          return JSON.stringify(
            { ok: false, error: `A requirement can be added in any phase of a live run, and this run is terminal (${state.phase}). design_resume reopens it; add the requirement then.` },
            null,
            2,
          )
        }
        const prefix = state.namespace ? `${state.namespace}-R-` : "R-"
        const id = args.id ? String(args.id).trim() : nextId(state, prefix, state.requirements.items)
        if (state.namespace && !id.startsWith(prefix)) return JSON.stringify({ ok: false, error: `Requirement id '${id}' must start with '${prefix}'.` }, null, 2)
        if (state.requirements.items.some((r: any) => r.id === id)) {
          return JSON.stringify({ ok: false, error: `Requirement id '${id}' already exists.` }, null, 2)
        }
        const systemReqs: string[] = args.system_reqs || []
        if (systemReqs.length) {
          if (!state.parent_slug) return JSON.stringify({ ok: false, error: "system_reqs apply only to a subsystem run." }, null, 2)
          const root = await readState(ctx.directory, state.parent_slug)
          const allowed = new Set<string>((root?.requirements?.items || []).filter((r: any) => r.priority === "must" || r.priority === "should").map((r: any) => r.id))
          const bad = systemReqs.filter((r) => !allowed.has(r))
          if (bad.length) return JSON.stringify({ ok: false, error: `system_reqs must cite must/should requirements of '${state.parent_slug}': ${bad.join(", ")}` }, null, 2)
        }
        // Amending a confirmed ledger bumps its version and keeps it frozen.
        if (state.requirements.frozen) state.requirements.version += 1
        const item: any = { id, text: args.text, priority: args.priority, acceptance: args.acceptance || "", status: "open" }
        // Joining a confirmed ledger, it carries the round it arrived in: no acceptance stands until a
        // Falsifier round that began after it has passed over the design.
        const late = state.requirements.frozen === true
        if (late) item.added = { round: state.round, version: state.requirements.version, at: nowIso() }
        if (systemReqs.length) item.system_reqs = systemReqs
        else if (state.namespace) item.traced = false
        state.requirements.items.push(item)
        // Kept in id order: calls made in parallel with explicit ids arrive in any order.
        state.requirements.items.sort((a: any, b: any) => String(a.id).localeCompare(String(b.id), "en", { numeric: true }))
        await writeRequirements(ctx.directory, state)
        if (state.parent_slug && systemReqs.length) await mergeRootTraceability(ctx.directory, state, item)
        await saveState(ctx.directory, state)
        // The root's traceability guard reads the subsystem's ledger.
        await afterRunChange(ctx.directory, state)
        // What the Referee can tell the user: who has the requirement, and what waits for it.
        const note = !late
          ? undefined
          : state.round === 0
            ? `${id} joined the confirmed ledger before the first round. The Architect is told of it at its next turn (a first design already being written may not cover it), and the Falsifier reviews the design against it from round 1.`
            : `${id} joined the ledger in round ${state.round} (${state.phase}), after that round's review began. The Architect and the Falsifier are each told of it at their next turn, and the design cannot be accepted until a Falsifier round that began after it has passed.`
        return JSON.stringify({ ok: true, id, ...(note ? { note } : {}), status: statusOf(state) }, null, 2)
      },
      { tool: "design_add_requirement", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_AMEND_REQUIREMENT = tool({
  description: "Amend an existing requirement (text, priority and/or acceptance) after a ruling changes what it says. Bumps the ledger version if frozen and keeps the old values in the item's amended history.",
  args: {
    slug: z.string().optional(),
    id: z.string().describe("Existing requirement id."),
    text: z.string().optional().describe("New requirement statement."),
    priority: z.enum(["must", "should", "could", "wont"]).optional().describe("New MoSCoW priority."),
    acceptance: z.string().optional().describe("New acceptance criteria."),
    reason: z.string().describe("Why, e.g. 'user ruling on F-006'."),
  },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        // Rulings land mid-round, so an amendment is legal in any live phase.
        if (TERMINAL.has(state.phase)) return JSON.stringify({ ok: false, error: `Run is terminal (${state.phase}); the ledger is closed.` }, null, 2)
        const item = state.requirements.items.find((r: any) => r.id === args.id)
        if (!item) return JSON.stringify({ ok: false, error: `Unknown requirement id '${args.id}'.` }, null, 2)
        const fields = ["text", "priority", "acceptance"].filter((k) => (args as any)[k] !== undefined && (args as any)[k] !== item[k])
        if (!fields.length) return JSON.stringify({ ok: false, error: "Nothing to change: give a different text, priority or acceptance." }, null, 2)
        if (state.requirements.frozen) state.requirements.version += 1
        const before = { text: item.text, priority: item.priority, acceptance: item.acceptance }
        for (const k of fields) item[k] = (args as any)[k]
        item.amended = [...(item.amended || []), { version: state.requirements.version, at: nowIso(), reason: args.reason, before }]
        await writeRequirements(ctx.directory, state)
        await saveState(ctx.directory, state)
        await afterRunChange(ctx.directory, state)
        return JSON.stringify({ ok: true, id: item.id, status: statusOf(state) }, null, 2)
      },
      { tool: "design_amend_requirement", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_CONFIRM_REQUIREMENTS = tool({
  description: "Freeze the requirement ledger (with a version) and move the run to the design phase.",
  args: { slug: z.string().optional() },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        assertPhase(state, ["eliciting", "awaiting_confirmation"])
        if (state.requirements.items.length === 0) return JSON.stringify({ ok: false, error: "No requirements to confirm." }, null, 2)
        state.requirements.frozen = true
        state.phase = "designing"
        await writeRequirements(ctx.directory, state)
        await saveState(ctx.directory, state)
        return JSON.stringify({ ok: true, status: statusOf(state) }, null, 2)
      },
      { tool: "design_confirm_requirements", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_BEGIN_ROUND = tool({
  description: "Referee-only: begin a review round. Moves the run to the falsify phase so the Falsifier can submit a verdict.",
  args: { slug: z.string().optional() },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        if (state.phase === "awaiting_decomposition") return JSON.stringify({ ok: false, error: "Run is awaiting decomposition; call design_decompose." }, null, 2)
        assertPhase(state, ["designing"])
        if (state.paused) return JSON.stringify({ ok: false, error: "Run is paused; call design_resume first." }, null, 2)
        if (state.design_revision === "v0") return JSON.stringify({ ok: false, error: "No design revision yet; the Architect must produce v1 first." }, null, 2)
        beginRound(state)
        await saveState(ctx.directory, state)
        return JSON.stringify({ ok: true, round: state.round, status: statusOf(state) }, null, 2)
      },
      { tool: "design_begin_round", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_RECORD_EVIDENCE = tool({
  description: "Record an evidence artifact (a command and its output, or a citation) so findings can cite it. Returns an evidence id (E-###). Findings with executable/model_checked class must cite a recorded executable/model_checked/authoritative artifact or they are downgraded. Run the check on its own (no trailing echo/true, no pipe): a command that masks the exit status is recorded as suspect, with the reason, and cannot back a binding finding; a trailing status print such as `; echo \"exit=$?\"` is read back as the exit code.",
  args: {
    slug: z.string().optional(),
    class: z.enum(["executable", "authoritative", "model_checked", "structured_argument"]).describe("Evidence class."),
    output: z.string().optional().describe("The observed output, citation text, or the reasoning. For a dispatched agent's executable/model_checked evidence the plugin records the captured bash output instead."),
    command: z
      .string()
      .optional()
      .describe(
        `The command run, for executable/model_checked evidence. For a dispatched agent it must be, character for character, a command it ran with the shell tool this turn (among its last ${SHELL_RUNS_KEPT}); omit it to record the command run last.`,
      ),
    exit_code: z.number().int().optional(),
    artifact_ref: z.string().optional().describe("Artifact section this evidence bears on."),
  },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        if (TERMINAL.has(state.phase) || state.phase === "eliciting" || state.phase === "awaiting_confirmation") return JSON.stringify({ ok: false, error: "No round in progress." }, null, 2)
        let { output, command, exit_code } = args
        let captured = false
        const sessionID = ctx.sessionID
        if (sessionID && (state.managed_sessions || []).includes(sessionID) && (args.class === "executable" || args.class === "model_checked")) {
          let runs = shellRuns.get(sessionID) || []
          if (state.dispatch?.child_session_id === ctx.sessionID) runs = runs.filter((r) => r.at >= Date.parse(state.dispatch.started_at))
          const want = args.command?.trim()
          const run = [...runs].reverse().find((r) => !want || r.command === want)
          if (!run) {
            const recent = runs.slice(-5).map((r) => `- ${r.command}`).join("\n")
            const window = runs.length >= SHELL_RUNS_KEPT ? ` Only a turn's last ${SHELL_RUNS_KEPT} commands are kept, so record a check right after running it.` : ""
            return JSON.stringify(
              {
                ok: false,
                error: `executable/model_checked evidence must come from a command run with the shell tool in this turn. Run it, then record it with exactly the same command line (or omit command to record the one run last).${window}${recent ? `\nCommands run this turn (most recent last):\n${recent}` : ""}`,
              },
              null,
              2,
            )
          }
          command = run.command
          output = run.output
          exit_code = run.exit ?? undefined
          captured = true
        }
        if (!output?.trim()) {
          // Absence is evidence too: a captured command that printed nothing and exited non-zero (a
          // grep with no match) is recorded as exactly that. Typed-in output is still required.
          if (!(captured && typeof exit_code === "number" && exit_code !== 0)) {
            return JSON.stringify({ ok: false, error: "output is required (nothing was captured for this evidence)." }, null, 2)
          }
          output = ""
        }
        // A trailing `; echo "exit=$?"` reports the status it masks: record that, not echo's 0. After
        // a pipe it reports the pipe's last stage, so there is nothing to recover.
        const recovered = command && pipesACheck(command ?? "") ? null : recoverExit(command ?? "", String(output))
        if (recovered != null) exit_code = recovered
        const id = nextId(state, "E-", state.evidence)
        const output_preview = String(output).slice(0, 2000)
        const [revision, script, environment] = await Promise.all([gitState(ctx.directory), scriptInfo(ctx.directory, command), environmentInfo()])
        // Why the record cannot back a binding finding (null when it can), kept on the record.
        const suspect = evidenceProblem({ command, exit_code: exit_code ?? null, output_preview, exit_code_recovered: recovered != null })
        // Who recorded it matters: a finding cannot be backed by an artifact the reviewed
        // party recorded itself. The Referee session is the user side of the run.
        const recorder = (await callerRun(ctx.directory, ctx.sessionID))?.role || "referee"
        const rec = {
          id,
          class: args.class,
          command: command || null,
          exit_code: exit_code ?? null,
          // True when the exit code was read back from a status trailer rather than the shell.
          ...(recovered != null ? { exit_code_recovered: true } : {}),
          captured,
          digest: digest(output),
          output_preview,
          artifact_ref: args.artifact_ref || null,
          round: state.round,
          at: nowIso(),
          commit: revision.commit,
          base_commit: revision.base_commit,
          tag: revision.tag,
          branch: revision.branch,
          dirty: revision.dirty,
          script_digest: script.script_digest,
          script_path: script.script_path,
          environment,
          suspect,
          recorded_by: recorder,
          recorded_session: ctx.sessionID || null,
        }
        state.evidence.push(rec)
        await writeJsonAtomic(path.join(designDir(ctx.directory, slug), ".crucible", "evidence", `${id}.json`), { ...rec, output })
        await saveState(ctx.directory, state)
        return JSON.stringify(
          {
            ok: true,
            id,
            captured,
            digest: rec.digest,
            commit: rec.commit,
            base_commit: rec.base_commit,
            tag: rec.tag,
            branch: rec.branch,
            dirty: rec.dirty,
            script_digest: rec.script_digest,
            script_path: rec.script_path,
            exit_code: rec.exit_code,
            ...(rec.exit_code_recovered ? { exit_code_recovered: true } : {}),
            suspect,
            // How to fix it, so the agent does not have to guess from the reason alone.
            hint: suspect
              ? "This record is visible but cannot back a binding finding. Rerun the check on its own: no trailing echo or true, no other command after a pipe, no exit-0 override. To record that something is ABSENT (a grep with no match), run the grep on its own: its exit status 1 and empty output are the evidence. The plugin records the exit code itself."
              : recovered != null
                ? `Recorded exit code ${recovered} from the command's own status print. Next time drop the trailing echo; the exit code is captured automatically.`
                : undefined,
            status: statusOf(state),
          },
          null,
          2,
        )
      },
      { tool: "design_record_evidence", roles: ["architect", "falsifier"] },
    )
  },
})

const DESIGN_RECORD_DECISION = tool({
  description: "Architect/Referee: record a design decision in the decision ledger, amend one by id, or supersede a prior one (set supersedes to its id).",
  args: {
    slug: z.string().optional(),
    decision: z.string().describe("The decision."),
    rationale: z.string().optional(),
    alternatives: z.array(z.string()).optional(),
    id: z.string().optional().describe("Stable id (D-###); auto-assigned if omitted."),
    supersedes: z.string().optional().describe("Id of a decision this supersedes."),
  },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        if (TERMINAL.has(state.phase) || state.phase === "eliciting" || state.phase === "awaiting_confirmation") return JSON.stringify({ ok: false, error: "No active round to record a decision for." }, null, 2)
        // A supersedes naming no decision used to be recorded and to supersede nothing, without a word.
        if (args.supersedes && args.supersedes !== args.id && !state.decisions.some((d: any) => d.id === args.supersedes)) {
          const known = state.decisions.map((d: any) => d.id).join(", ")
          return JSON.stringify({ ok: false, error: `supersedes '${args.supersedes}' names no recorded decision (${known || "none recorded yet"}).` }, null, 2)
        }
        const item: any = { decision: args.decision, rationale: args.rationale, alternatives: args.alternatives, id: args.id, supersedes: args.supersedes }
        upsertDecisions(state, [item])
        await notifyEscalations(ctx.directory, state)
        await saveState(ctx.directory, state)
        return JSON.stringify({ ok: true, id: item.id, escalation: state.escalation, status: statusOf(state) }, null, 2)
      },
      { tool: "design_record_decision", roles: ["architect"] },
    )
  },
})

const DESIGN_SUBMIT_VERDICT = tool({
  description:
    "Falsifier: submit the round verdict as a JSON string. Stores the verdict and the coverage matrix. A verdict with a citation that does not resolve, an unknown value or a wrong round is refused, each problem naming what is accepted; an accepted one returns `notes` for every finding the plugin downgraded, rejected as noise or made advisory, with the reason.",
  args: { slug: z.string().optional(), verdict_json: z.string().describe("JSON verdict object as a string.") },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        // One verdict per round: a second submit (any phase) is the stored one.
        if (state.verdicts[state.round]) {
          return JSON.stringify({ ok: true, already: true, round: state.round, status: statusOf(state) }, null, 2)
        }
        assertPhase(state, ["falsifying"])
        let verdict: any
        try {
          verdict = JSON.parse(args.verdict_json)
        } catch (e: any) {
          return JSON.stringify({ ok: false, error: `verdict_json is not valid JSON: ${e.message}` }, null, 2)
        }
        // Citations must be real: requirement ids from this run's ledger (or its parent's, for a
        // subsystem), and an artifact_ref naming a file that exists.
        const parent = state.parent_slug ? await readState(ctx.directory, state.parent_slug) : null
        const problems = verdictProblems(state, verdict, {
          artifactExists: (ref) => artifactRefResolves(ctx.directory, slug, ref),
          constraints: await constraintsDoc(ctx.directory, slug, state.parent_slug),
          requirementIds: (parent?.requirements?.items || []).map((r: any) => r.id),
        })
        if (problems.length) return JSON.stringify({ ok: false, error: problems[0], problems }, null, 2)
        for (const f of verdict.findings) f.id = String(f.id).trim()
        downgradeUnbackedEvidence(state, verdict)

        const round = state.round
        state.verdicts[round] = verdict
        await writeJsonAtomic(path.join(designDir(ctx.directory, slug), ".crucible", "verdicts", `round-${String(round).padStart(2, "0")}.json`), verdict)
        state.coverage.examined = recentlyExamined(state)
        refreshCoverage(state)
        // Classify now so status, gate, and parent blocks read the ladder's result.
        applyValidation(state, round, verdict, null)
        // The previous round's finding escalations are moot now.
        withdrawStaleEscalations(state)
        // Record the escalations now, but put them to the user only after the Architect answers: a fix can settle them.
        for (const f of state.open_findings) {
          if (f.round !== round || f.status === "rejected_noise") continue
          if (awaitsUser(f)) addEscalation(state, { requirement_id: f.id, kind: "finding", round, reason: `${f.severity} ${f.id}: ${adjudicationWhy(f)}` })
          else if (f.category === "requirement_gap" && GATE_SEVERITIES.has(f.severity)) {
            addEscalation(state, { requirement_id: f.id, kind: "finding", round, reason: `requirement_gap finding '${f.id}' needs user ratification` })
          }
        }
        state.phase = "responding"
        // A verification pass settles the pending acceptance without another Architect turn.
        if (state.verify) {
          const fixes = (state.verify.ids || []).length > 0
          state.phase = settleVerification(state)
          if (state.phase === "budget_stopped") state.stop_reason = fixes ? "fix_not_verified" : "late_requirement_open"
        }
        // A clean verification of a decompose root's own design opens its decomposition hold.
        const ingested = state.phase === "awaiting_decomposition" && (await holdForDecomposition(ctx.directory, slug, state))
        await propagateBlocks(ctx.directory, state, false)
        await finalizeTerminal(ctx.directory, state)
        // A terminal verdict can still leave a held finding for the user; only non-terminal rounds defer to the Architect.
        if (TERMINAL.has(state.phase)) await notifyEscalations(ctx.directory, state)
        await saveState(ctx.directory, state)
        if (ingested) await pumpChildren(ctx.directory, slug)
        if (TERMINAL.has(state.phase)) await afterRunChange(ctx.directory, state)
        const notes = verdictNotes(state, verdict)
        return JSON.stringify({ ok: true, round, findings: state.open_findings.length, ...(notes.length ? { notes } : {}), coverage_gaps: state.coverage.gaps, status: statusOf(state) }, null, 2)
      },
      { tool: "design_submit_verdict", roles: ["falsifier"] },
    )
  },
})

const DESIGN_RESPOND = tool({
  description: "Architect: submit dispositions for the current findings as a JSON string. On the initial call produces v1; after a verdict it produces the next revision and triggers validation. May include a decisions array.",
  args: { slug: z.string().optional(), response_json: z.string().describe("JSON response object as a string.") },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        if (state.phase === "designing" && state.design_revision !== "v0") {
          return JSON.stringify({ ok: false, error: "This run already has an initial design; begin a round and submit a verdict before responding." }, null, 2)
        }
        assertPhase(state, ["designing", "responding"])
        let response: any
        try {
          response = JSON.parse(args.response_json)
        } catch (e: any) {
          return JSON.stringify({ ok: false, error: `response_json is not valid JSON: ${e.message}` }, null, 2)
        }
        const wasResponding = state.phase === "responding"
        const problems = responseProblems(state, response, !wasResponding, { artifactExists: (ref) => artifactRefResolves(ctx.directory, slug, ref) })
        if (problems.length) return JSON.stringify({ ok: false, error: problems[0], problems }, null, 2)
        if (Array.isArray(response.decisions)) upsertDecisions(state, response.decisions)

        const round = state.round
        const reviewedRevision = state.design_revision
        state.responses[wasResponding ? round : "initial"] = response
        state.design_revision = nextRevision(state.design_revision)

        state.spec_lines = await specSize(ctx.directory, slug)
        const specBudget = state.budgets.max_spec_lines
        if (specBudget && state.spec_lines > specBudget) {
          if (!state.spec_over_notified) {
            state.spec_over_notified = true
            addEscalation(state, { requirement_id: "spec-budget", kind: "guard", reason: `design is ${state.spec_lines} lines (budget ${specBudget}); simplify` })
          }
        } else if ((state.escalations || []).some((e: any) => e.requirement_id === "spec-budget")) {
          // Back within budget: withdraw the stale escalation and re-arm the alert.
          removeEscalation(state, "spec-budget")
          state.spec_over_notified = false
        }

        if (!wasResponding) {
          await notifyEscalations(ctx.directory, state)
          await saveState(ctx.directory, state)
          return JSON.stringify({ ok: true, phase: state.phase, revision: state.design_revision, status: statusOf(state) }, null, 2)
        }

        await writeJsonAtomic(path.join(designDir(ctx.directory, slug), ".crucible", "responses", `round-${String(round).padStart(2, "0")}.json`), response)
        recordRound(state, response, reviewedRevision)
        // A decompose root holds once its own gate is clean; the Architect writes decomposition.json.
        let ingested = false
        if (state.decompose && (state.subsystems || []).length === 0) {
          const withinBudget = !state.budgets.max_spec_lines || (state.spec_lines || 0) <= state.budgets.max_spec_lines
          const gateClean = boardClean(state) && withinBudget
          if (gateClean && !isAcceptedTerminal(state.phase)) {
            // Subsystems are designed on top of this: fixes the Falsifier has not seen, and requirements
            // added after the round began, get one pass first.
            const fixes = unverifiedFixes(state).map((f: any) => f.id)
            if (fixes.length || unreviewedRequirements(state).length) state.verify = { target: "awaiting_decomposition", ids: fixes, round: state.round }
            else ingested = await holdForDecomposition(ctx.directory, slug, state)
          }
        }
        await notifyEscalations(ctx.directory, state)
        await toastProgress(ctx.directory, state)
        await finalizeTerminal(ctx.directory, state)
        // Subsystem blocks follow this round's validated findings; advance only after the root persists.
        const reopened = await propagateBlocks(ctx.directory, state, true)
        await saveState(ctx.directory, state)
        for (const s of reopened) await advance(ctx.directory, s)
        if (ingested) await pumpChildren(ctx.directory, slug)
        await afterRunChange(ctx.directory, state)
        const after = (await readState(ctx.directory, slug)) || state
        return JSON.stringify({ ok: true, phase: after.phase, revision: after.design_revision, status: statusOf(after) }, null, 2)
      },
      { tool: "design_respond", roles: ["architect"] },
    )
  },
})

const DESIGN_DISPATCH = tool({
  description: "Referee-only: start/continue the automated loop by dispatching the next agent (architect or falsifier) in a child session.",
  args: { slug: z.string().optional() },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        if (TERMINAL.has(state.phase)) return JSON.stringify({ ok: false, error: `Run is terminal: ${state.phase}.` }, null, 2)
        if (state.paused) return JSON.stringify({ ok: false, error: "Run is paused; call design_resume first." }, null, 2)
        if (state.phase === "eliciting" || state.phase === "awaiting_confirmation") return JSON.stringify({ ok: false, error: "Confirm the requirement ledger first." }, null, 2)
        if (state.dispatch) return JSON.stringify({ ok: true, already: true, dispatch: state.dispatch }, null, 2)
        await bindSession(ctx.directory, ctx.sessionID, slug)
        // The session driving the run now speaks for the user.
        if (!state.parent_slug && ctx.sessionID && state.session_id !== ctx.sessionID) {
          state.session_id = ctx.sessionID
          await saveState(ctx.directory, state)
        }
        await advance(ctx.directory, slug)
        const after = await readState(ctx.directory, slug)
        if (!after) return JSON.stringify({ ok: false, error: "Run state disappeared during dispatch." }, null, 2)
        return JSON.stringify({ ok: true, phase: after.phase, round: after.round, dispatch: after.dispatch ? { role: after.dispatch.role, child: after.dispatch.child_session_id } : null }, null, 2)
      },
      { tool: "design_dispatch", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_DECOMPOSE = tool({
  description: "Referee-only: ingest or re-ingest a decomposition manifest, validate it, and create/reconcile the subsystem runs (decompose roots only; an established root may be re-ingested after the manifest changes, including when terminal).",
  args: {
    slug: z.string().optional(),
    decomposition_json: z.string().optional().describe("The decomposition manifest as JSON. Omit to ingest the run's decomposition.json (written by the Architect)."),
  },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        if (!state.decompose) return JSON.stringify({ ok: false, error: "Run is not a root; start it with design_start({decompose:true})." }, null, 2)
        const existing = (state.subsystems || []).length > 0
        // An accepted root may be re-ingested to repair a manifest that was amended
        // after its last ingest. Stopped/blocked/failed roots stay closed.
        if (TERMINAL.has(state.phase) && !isAcceptedTerminal(state.phase)) {
          return JSON.stringify({ ok: false, error: `Run is terminal (${state.phase}); decomposition is closed.` }, null, 2)
        }
        if (!existing && state.phase !== "awaiting_decomposition") {
          return JSON.stringify({ ok: false, error: "design_decompose requires the decomposition hold (awaiting_decomposition)." }, null, 2)
        }
        let manifest: any
        if (args.decomposition_json) {
          try {
            manifest = JSON.parse(args.decomposition_json)
          } catch (e: any) {
            return JSON.stringify({ ok: false, error: `decomposition_json is not valid JSON: ${e.message}` }, null, 2)
          }
        } else {
          manifest = await readDecompositionManifest(ctx.directory, slug)
          if (!manifest) return JSON.stringify({ ok: false, error: `No decomposition_json given and no ${relDesignDir(ctx.directory, slug)}/decomposition.json found.` }, null, 2)
        }
        const { problems } = validateDecomposition(state, slug, manifest)
        if (problems.length) return JSON.stringify({ ok: false, problems }, null, 2)
        const subs = await ingestDecomposition(ctx.directory, slug, state, manifest, existing)
        if (TERMINAL.has(state.phase)) await finalizeTerminal(ctx.directory, state)
        else await pumpChildren(ctx.directory, slug)
        const after = await readState(ctx.directory, slug)
        return JSON.stringify(
          { ok: true, subsystems: subs.map((s: any) => s.slug), traceability_gaps: after ? traceabilityGaps(after) : [], status: statusOf(after || state) },
          null,
          2,
        )
      },
      { tool: "design_decompose", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_ESCALATIONS = tool({
  description: "List pending escalations across this session's runs (root and subsystems), with the related finding, so the user can ratify them.",
  args: { slug: z.string().optional() },
  async execute(args, ctx) {
    const items: any[] = []
    for (const slug of await lookupSlugs(ctx.directory, ctx.sessionID, args.slug)) {
      const st = await readState(ctx.directory, slug)
      if (!st) continue
      // Every pending escalation, not just the primary mirror.
      for (const e of pendingEscalations(st)) {
        const findingLinked = isFindingEscalation(e)
        const f = findingLinked ? (st.open_findings || []).find((x: any) => x.id === e.requirement_id) : null
        items.push({
          slug,
          phase: st.phase,
          paused: st.paused === true,
          kind: findingLinked ? "finding" : "notice",
          escalation: e,
          finding: f ? { id: f.id, severity: f.severity, category: f.category, status: f.status, contested: f.contested === true, architect: f.disposition || null, claim: f.claim } : null,
          // The escalation references a finding id that no longer exists; clearing it is enough.
          stale: findingLinked && !f,
        })
      }
    }
    return JSON.stringify(
      {
        ok: true,
        count: items.length,
        escalations: items,
        hint: "Decide a finding with design_decide { finding_id, decision: resolved|accepted_risk|reopen }; acknowledge a notice with decision accepted_risk.",
      },
      null,
      2,
    )
  },
})

const DESIGN_DECIDE = tool({
  description: "Referee/user: adjudicate a finding (resolve, accept the risk, or reopen it), or acknowledge a non-finding notice. Finds the item across this session's runs.",
  args: { slug: z.string().optional(), finding_id: z.string().describe("Finding (or escalation) id to adjudicate."), decision: z.enum(["resolved", "accepted_risk", "reopen"]), rationale: z.string().optional() },
  async execute(args, ctx) {
    await assertCaller(ctx.directory, ctx.sessionID, "design_decide", REFEREE_ONLY)
    // Locate the run holding the finding: escalation match, then open finding, then explicit slug.
    const explicit = new Set<string>()
    if (args.slug) explicit.add(normalizeSlug(args.slug))
    const candidates = new Set<string>([...explicit, ...(await lookupSlugs(ctx.directory, ctx.sessionID, args.slug))])
    const scored: Array<{ slug: string; score: number; open: boolean }> = []
    for (const slug of candidates) {
      const st = await readState(ctx.directory, slug)
      if (!st) continue
      const f = (st.open_findings || []).find((x: any) => x.id === args.finding_id)
      if (!f) continue
      const open = !isSettled(f)
      const escalated = pendingEscalations(st).some((e: any) => e.requirement_id === args.finding_id)
      const score = (escalated ? 4 : 0) + (open ? 2 : 0) + (explicit.has(slug) ? 1 : 0)
      scored.push({ slug, score, open })
    }
    scored.sort((a, b) => b.score - a.score)
    if (scored.length === 0) {
      // No finding by that id: it may be a non-finding notice or a stale escalation to clear.
      for (const slug of candidates) {
        const st = await readState(ctx.directory, slug)
        if (!st) continue
        const e = pendingEscalations(st).find((x: any) => x.requirement_id === args.finding_id)
        if (!e) continue
        return lockedState(ctx.directory, slug, ctx.sessionID, async (_s, state) => {
          let result: any
          if (isFindingEscalation(e)) {
            removeEscalation(state, args.finding_id)
            result = { ok: true, slug, cleared: true, reason: `finding '${args.finding_id}' is no longer present; stale escalation cleared` }
          } else {
            acknowledgeEscalation(state, args.finding_id)
            result = {
              ok: true,
              slug,
              acknowledged: true,
              reason: `'${args.finding_id}' acknowledged; it will not be raised again unless its situation changes. The underlying gate still applies.`,
            }
          }
          if (TERMINAL.has(state.phase)) await writeOpenIssues(ctx.directory, state)
          await saveState(ctx.directory, state)
          return JSON.stringify(result, null, 2)
        })
      }
      return JSON.stringify({ ok: false, error: `Finding '${args.finding_id}' is not open in any run for this session.` }, null, 2)
    }
    const top = scored[0]
    if (scored[1] && scored[1].score === top.score && scored[1].open && top.open && scored[1].slug !== top.slug) {
      return JSON.stringify({ ok: false, error: `Finding '${args.finding_id}' is open in both ${top.slug} and ${scored[1].slug}; pass an explicit slug to choose.` }, null, 2)
    }
    const target = top.slug
    return lockedState(ctx.directory, target, ctx.sessionID, async (slug, state) => {
      const finding = state.open_findings.find((f: any) => f.id === args.finding_id)
      if (!finding) return JSON.stringify({ ok: false, error: `Unknown finding '${args.finding_id}'.` }, null, 2)
      // A question can outlive the Architect's answer: do not let a stale "resolve"/"accept risk" undo a settled finding.
      const settled = finding.status === "resolved" || finding.status === "accepted_risk"
      const escalated = pendingEscalations(state).some((e: any) => e.requirement_id === args.finding_id)
      if (settled && !escalated && args.decision !== "reopen") {
        return JSON.stringify(
          { ok: true, slug, already: true, finding, reason: `finding '${args.finding_id}' is already ${finding.status}; no user ruling was applied` },
          null,
          2,
        )
      }
      state.adjudications = state.adjudications || {}
      const round = finding.round ?? state.round
      if (args.decision === "reopen") {
        // Reopen: a finding waiting on the user now stands (and stays so for the Architect); others re-run the ladder.
        const { status, ratified } = reopenStatus(state, finding)
        if (ratified) state.adjudications[args.finding_id] = { decision: "binding", round }
        else delete state.adjudications[args.finding_id]
        finding.status = status
        finding.contested = false
        finding.decided_by = null
      } else {
        finding.status = args.decision
        finding.contested = false
        finding.decided_by = "user"
        // Persist so a later Architect response cannot undo it.
        state.adjudications[args.finding_id] = { decision: args.decision, round }
      }
      finding.decision_rationale = args.rationale || ""
      // Adjudicating a finding withdraws an escalation that pointed at it.
      removeEscalation(state, args.finding_id)
      // A root's subsystem blocks follow the adjudicated status.
      const reopened = await propagateBlocks(ctx.directory, state, true)
      // The ruling may be all the last scored round was waiting for.
      const changed = rescore(state)
      if (changed && TERMINAL.has(state.phase)) await finalizeTerminal(ctx.directory, state)
      else if (TERMINAL.has(state.phase)) await writeOpenIssues(ctx.directory, state)
      await saveState(ctx.directory, state)
      for (const s of reopened) await advance(ctx.directory, s)
      if (changed) await afterRunChange(ctx.directory, state)
      // A run that now awaits a verification pass (or its Architect) is driven on.
      if ((state.phase === "responding" || (changed && state.verify)) && !state.dispatch) await advance(ctx.directory, slug)
      return JSON.stringify({ ok: true, slug, finding, status: statusOf(state) }, null, 2)
    })
  },
})

const DESIGN_PROTOCOL = tool({
  description: "Return the Crucible protocol: roles, phases, tool list, schemas, validation ladder, and rules. Agents call this on their first dispatch.",
  args: {},
  async execute() {
    return PROTOCOL
  },
})

const DESIGN_STATUS = tool({
  description: "Show the Crucible run status, including decomposition and traceability for roots.",
  args: { slug: z.string().optional() },
  async execute(args, ctx) {
    const { slug } = await requireState(ctx.directory, args.slug, ctx.sessionID)
    await assertCaller(ctx.directory, ctx.sessionID, "design_status", ["architect", "falsifier"], slug)
    const state = (await refreshDecomposition(ctx.directory, slug)) || (await readState(ctx.directory, slug))
    return JSON.stringify(
      {
        ...summarize(state),
        design_dir: relDesignDir(ctx.directory, slug),
        constraints: await constraintsOf(ctx.directory, state),
        parent_slug: state.parent_slug || null,
        domains: state.domains || [],
        subsystems: (state.subsystems || []).map((s: any) => s.slug || s.name),
        waiting_on: state.waiting_on || [],
        children: state.children || [],
        config: configOf(state, ctx.directory),
        // How often this run's agents were refused, and by which tool: the cost of the rules.
        refusals: refusalSummary(await readRefusals(ctx.directory, slug)),
        command_trace: commandTraceSummary(await readCommands(ctx.directory, slug)),
        traceability_gaps: traceabilityGaps(state),
        traceability_blocked: state.traceability_blocked === true,
        interfaces: state.interfaces || [],
        interface_gaps: interfaceGaps(state),
        interface_blocked: state.interface_blocked === true,
        acceptance_blocked_by_parent: state.acceptance_blocked_by_parent || null,
        parent_block_findings: state.parent_block_findings || [],
      },
      null,
      2,
    )
  },
})

const DESIGN_LIST = tool({
  description: "List Crucible runs in this worktree, optionally a root's subtree, with phase/round/terminal and scale fields.",
  args: { root: z.string().optional().describe("Return only this root and its children.") },
  async execute(args, ctx) {
    const bound = new Set((await boundRunsIn(ctx.directory, ctx.sessionID)).map((r: any) => r.slug))
    const current = await resolveSlug(ctx.directory, undefined, ctx.sessionID)
    const all: any[] = []
    for (const slug of await worktreeSlugs(ctx.directory)) {
      const st = await readState(ctx.directory, slug)
      if (!st) {
        // A run whose state cannot be read is still on disk. It is listed, with the reason.
        const damage = await stateDamage(ctx.directory, slug)
        if (damage) {
          all.push({ slug, damaged: true, state_file: damage.file, reason: damage.reason, parent_slug: null, updated_at: (await fs.stat(damage.file)).mtime.toISOString() })
        }
        continue
      }
      all.push({
        slug,
        system: st.system,
        phase: st.phase,
        round: st.round,
        revision: st.design_revision,
        paused: st.paused === true,
        parent_slug: st.parent_slug || null,
        domains: st.domains || [],
        waiting_on: st.waiting_on || [],
        escalation: st.escalation ? { requirement_id: st.escalation.requirement_id, reason: st.escalation.reason, status: st.escalation.status } : null,
        terminal: TERMINAL.has(st.phase),
        bound_to_session: bound.has(slug),
        current: slug === current,
        updated_at: st.updated_at,
      })
    }
    let runs = all
    if (args.root) {
      const root = normalizeSlug(args.root)
      runs = all.filter((r) => r.slug === root || r.parent_slug === root)
    }
    runs.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))
    return JSON.stringify({ ok: true, current, runs }, null, 2)
  },
})

const DESIGN_GET_CONTEXT = tool({
  description: "Return the hand-off payload for an agent role (architect|falsifier).",
  args: { slug: z.string().optional(), role: z.enum(["architect", "falsifier"]).optional() },
  async execute(args, ctx) {
    const { slug, state } = await requireState(ctx.directory, args.slug, ctx.sessionID)
    // A dispatched agent reads only its own run: the hand-off carries the Architect's decisions.
    await assertCaller(ctx.directory, ctx.sessionID, "design_get_context", ["architect", "falsifier"], slug)
    // Bind the role to the calling session so a role cannot request the other's hand-off.
    let role: "architect" | "falsifier" = args.role || "architect"
    if (state.sessions?.architect === ctx.sessionID) role = "architect"
    else if (state.sessions?.falsifier === ctx.sessionID) role = "falsifier"
    // Loose ends are the Falsifier's to check for cross-subsystem gaps; only its prompt reads them.
    const loose = state.decompose && !state.parent_slug && state.subsystems.length && role === "falsifier" ? await rootLooseEnds(ctx.directory, state) : undefined
    return serializeHandoff(
      handoff(state, role, {
        designDir: relDesignDir(ctx.directory, slug),
        shellPolicy: effectiveShellPolicy(state, ctx.directory),
        looseEnds: loose,
        scratchDir: runScratch(slug),
        constraintIds: constraintIds(await constraintsDoc(ctx.directory, slug, state.parent_slug)),
        // As the design is on disk now: the Architect edits it during the turn that reads this.
        specLines: await specSize(ctx.directory, slug),
      }),
    )
  },
})

// A hand-off is serialized with one top-level key a line: as readable to a model as indented JSON,
// without the indentation, which was a tenth of its tokens on every call.
function serializeHandoff(value: any): string {
  return `{
${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`).join(",\n")}\n}`
}

const DESIGN_PAUSE = tool({
  description: "Pause the run (user interrupt).",
  args: { slug: z.string().optional(), reason: z.string().optional() },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        if (TERMINAL.has(state.phase)) return JSON.stringify({ ok: true, already: true, status: statusOf(state) }, null, 2)
        state.paused = true
        state.paused_reason = args.reason || "user_pause"
        // Abort the in-flight turn BEFORE clearing dispatch (abortSessions reads it).
        await abortSessions(ctx.directory, state, true)
        state.dispatch = null
        // Pausing a root pauses the whole effort: stop and flag its subsystems too.
        if (state.decompose && !state.parent_slug) {
          for (const sub of state.subsystems || []) {
            const child = await readState(ctx.directory, childSlug(state, sub))
            if (!child || TERMINAL.has(child.phase)) continue
            child.paused = true
            child.paused_reason = "parent_pause"
            await abortSessions(ctx.directory, child, true)
            child.dispatch = null
            await saveState(ctx.directory, child)
          }
        }
        await saveState(ctx.directory, state)
        return JSON.stringify({ ok: true, status: statusOf(state) }, null, 2)
      },
      { tool: "design_pause", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_RESUME = tool({
  description: "Resume a paused run, or reopen a terminal one.",
  args: { slug: z.string().optional() },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (slug, state) => {
        const wasPaused = state.paused === true
        const wasTerminal = TERMINAL.has(state.phase)
        if (!wasPaused && !wasTerminal) return JSON.stringify({ ok: false, error: "Run is not paused or terminal." }, null, 2)
        // A subsystem is resumed through its root: alone under a terminal root it could only stop again.
        if (state.parent_slug) {
          const root = await readState(ctx.directory, state.parent_slug)
          if (root && TERMINAL.has(root.phase)) return JSON.stringify({ ok: false, error: `Its root run '${state.parent_slug}' is terminal (${root.phase}); resume the root instead.` }, null, 2)
        }
        state.paused = false
        state.paused_reason = null
        if (wasTerminal) {
          // Reopen any terminal run with fresh progress counters.
          state.phase = state.stopped_from || "designing"
          state.stopped_from = null
          state.stop_reason = null
          resetProgressCounters(state)
        }
        if (!state.parent_slug && ctx.sessionID) state.session_id = ctx.sessionID
        await saveState(ctx.directory, state)
        await bindSession(ctx.directory, ctx.sessionID, slug)
        // Resuming a root resumes its subsystems and re-pumps the ready ones.
        if (state.decompose && !state.parent_slug) {
          for (const sub of state.subsystems || []) {
            const child = await readState(ctx.directory, childSlug(state, sub))
            if (!child) continue
            let changed = false
            if (child.paused) {
              child.paused = false
              child.paused_reason = null
              changed = true
            }
            // Reopen an unaccepted subsystem so a blocked effort can progress.
            if (TERMINAL.has(child.phase) && !isAcceptedTerminal(child.phase)) {
              child.phase = child.stopped_from || "designing"
              child.stopped_from = null
              child.dispatch = null
              child.stop_reason = null
              resetProgressCounters(child)
              changed = true
            }
            if (changed) await saveState(ctx.directory, child)
          }
          await pumpChildren(ctx.directory, slug)
          const fresh = await readState(ctx.directory, slug)
          if (fresh && !fresh.dispatch && !TERMINAL.has(fresh.phase) && fresh.phase !== "awaiting_decomposition") await advance(ctx.directory, slug)
        } else if (!state.dispatch && !TERMINAL.has(state.phase)) {
          await advance(ctx.directory, slug)
        }
        // A reopened subsystem is waited on by its root again.
        await afterRunChange(ctx.directory, state)
        const fresh = await readState(ctx.directory, slug)
        return JSON.stringify({ ok: true, status: statusOf(fresh || state) }, null, 2)
      },
      { tool: "design_resume", roles: REFEREE_ONLY },
    )
  },
})

const DESIGN_STOP = tool({
  description: "Stop the run permanently (resume can reopen it). On a root, stops its subsystems too.",
  args: { slug: z.string().optional(), reason: z.string().optional() },
  async execute(args, ctx) {
    return lockedState(
      ctx.directory,
      args.slug,
      ctx.sessionID,
      async (_slug, state) => {
        // An already-terminal run keeps its outcome; its subsystems are still stopped.
        const already = TERMINAL.has(state.phase)
        await abortSessions(ctx.directory, state)
        if (!already) {
          state.stopped_from = state.phase
          state.phase = "stopped"
          state.stop_reason = args.reason || "user_stop"
        }
        state.dispatch = null
        state.paused = false
        // Persist the terminal root before stopping subsystems.
        await saveState(ctx.directory, state)
        // Stopping a root marks non-terminal subsystems stopped so recovery never revives them.
        if (state.decompose && !state.parent_slug) {
          for (const sub of state.subsystems || []) {
            const child = await readState(ctx.directory, childSlug(state, sub))
            if (!child || TERMINAL.has(child.phase)) continue
            child.stopped_from = child.phase
            child.phase = "stopped"
            child.stop_reason = "parent_stopped"
            child.dispatch = null
            child.paused = false
            await finalizeTerminal(ctx.directory, child)
            await saveState(ctx.directory, child)
          }
          state.children = await buildChildren(ctx.directory, state)
          state.waiting_on = waitingOn(state)
        }
        if (!already) await finalizeTerminal(ctx.directory, state)
        await saveState(ctx.directory, state)
        // A stopped subsystem fails its root's gate.
        if (!already) await afterRunChange(ctx.directory, state)
        return JSON.stringify({ ok: true, ...(already ? { already: true } : {}), status: statusOf(state) }, null, 2)
      },
      { tool: "design_stop", roles: REFEREE_ONLY },
    )
  },
})

// All design_* tools, registered together in setup.
export const TOOL_DEFINITIONS: Record<string, any> = {
  design_start: DESIGN_START,
  design_config: DESIGN_CONFIG,
  design_add_requirement: DESIGN_ADD_REQUIREMENT,
  design_amend_requirement: DESIGN_AMEND_REQUIREMENT,
  design_confirm_requirements: DESIGN_CONFIRM_REQUIREMENTS,
  design_begin_round: DESIGN_BEGIN_ROUND,
  design_record_evidence: DESIGN_RECORD_EVIDENCE,
  design_record_decision: DESIGN_RECORD_DECISION,
  design_submit_verdict: DESIGN_SUBMIT_VERDICT,
  design_respond: DESIGN_RESPOND,
  design_dispatch: DESIGN_DISPATCH,
  design_decompose: DESIGN_DECOMPOSE,
  design_decide: DESIGN_DECIDE,
  design_escalations: DESIGN_ESCALATIONS,
  design_status: DESIGN_STATUS,
  design_list: DESIGN_LIST,
  design_get_context: DESIGN_GET_CONTEXT,
  design_protocol: DESIGN_PROTOCOL,
  design_pause: DESIGN_PAUSE,
  design_resume: DESIGN_RESUME,
  design_stop: DESIGN_STOP,
}
