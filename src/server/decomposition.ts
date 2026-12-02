// The scale model on disk: subsystem runs, traceability, interfaces, the manifest and its ingestion.

import * as fs from "node:fs/promises"
import * as path from "node:path"
import { REQUIRED_DIMENSIONS, addEscalation, childSlug, digest, effectiveRequired, interfaceGapDetails, looseEnds, manifestProblems, mergeRisks, newState, removeEscalation, slugify, subsystemBlocks, subsystemMatches } from "../core.ts"
import { designDir, relDesignDir } from "../paths.ts"
import { notify, notifyEscalations, promptReferee } from "./reporting"
import { TERMINAL, isAcceptedTerminal, isSettled } from "../shared.ts"
import { withLock } from "./state"
import { lockForRun, readState, saveState, stateDamage, writeJsonAtomic, writeRequirements } from "./store"

// Merge a child requirement's system_reqs into the root's traceability (caller holds the lock).
export async function mergeRootTraceability(dir: string, childState: any, item: any) {
  const root = await readState(dir, childState.parent_slug)
  if (!root) return
  root.traceability = root.traceability || []
  for (const sysId of item.system_reqs || []) {
    let entry = root.traceability.find((t: any) => t.system_req === sysId)
    if (!entry) {
      entry = { system_req: sysId, subsystems: [], subsystem_reqs: [] }
      root.traceability.push(entry)
    }
    if (!entry.subsystems.includes(childState.slug)) entry.subsystems.push(childState.slug)
    if (!entry.subsystem_reqs.includes(item.id)) entry.subsystem_reqs.push(item.id)
  }
  await saveState(dir, root)
}

// Rebuild a root's children summary from child state files.
export async function buildChildren(dir: string, root: any) {
  const out: any[] = []
  for (const sub of root.subsystems || []) {
    const slug = childSlug(root, sub)
    const child = await readState(dir, slug)
    if (!child) continue
    out.push({
      slug,
      name: sub.name,
      required: sub.required !== false,
      depends_on: sub.depends_on || [],
      phase: child.phase,
      round: child.round,
      acceptance_blocked_by_parent: child.acceptance_blocked_by_parent || null,
      untraced_must: (child.requirements?.items || []).filter((r: any) => r.priority === "must" && !(r.system_reqs && r.system_reqs.length)).length,
      // A child's accepted risks are part of the root's residual ledger (Warden F-008 class).
      risks: mergeRisks(child.risks || [], child.open_findings || []).map((r: any) => ({ ...r, subsystem: child.namespace || child.slug })),
      // Unresolved child findings are residual too: a root's release record must not look
      // clean while a subsystem still carries an open major/minor.
      findings: (child.open_findings || [])
        .filter((f: any) => !isSettled(f))
        .map((f: any) => ({
          id: f.id,
          severity: f.severity,
          category: f.category,
          status: f.status,
          claim: f.claim,
          subsystem: child.namespace || child.slug,
        })),
    })
  }
  return out
}

// The (effectively) required subsystems the root is still waiting on.
export function waitingOn(root: any) {
  const required = effectiveRequired(root)
  return (root.children || []).filter((c: any) => required.has(c.name) && !isAcceptedTerminal(c.phase)).map((c: any) => c.slug)
}

// A root cannot accept while a required subsystem is untraced or a declared interface is unsatisfiable.
export async function applyRootGuards(dir: string, root: any) {
  if (!root?.decompose || root.parent_slug) return
  const required = effectiveRequired(root)
  root.traceability_blocked = (root.children || []).some((c: any) => required.has(c.name) && (c.untraced_must || 0) > 0)
  if (root.traceability_blocked) {
    addEscalation(root, { requirement_id: "traceability", kind: "guard", reason: "a required subsystem has a must requirement not traced to a system requirement" })
  } else if ((root.escalations || []).some((e: any) => e.requirement_id === "traceability")) {
    // Traceability restored: withdraw the stale escalation.
    removeEscalation(root, "traceability")
  }
  const details = interfaceGapDetails(root)
  root.interface_gaps = details.map((d) => d.gap)
  root.interface_blocked = details.length > 0
  const settled = details.filter((d) => d.settled)
  if (settled.length) {
    addEscalation(root, { requirement_id: "interface", kind: "guard", reason: `interface gate: ${settled[0].gap}` })
  } else if ((root.escalations || []).some((e: any) => e.requirement_id === "interface")) {
    removeEscalation(root, "interface")
  }
  // A newly raised guard escalation reaches the user as a question dialog.
  await notifyEscalations(dir, root)
}

export async function refreshParent(dir: string, childState: any) {
  if (!childState?.parent_slug) return
  const root = await readState(dir, childState.parent_slug)
  if (!root) return
  root.children = await buildChildren(dir, root)
  root.waiting_on = waitingOn(root)
  await applyRootGuards(dir, root)
  await saveState(dir, root)
}

// Apply a root's gating subsystem findings to its children as acceptance blocks.
export async function propagateBlocks(dir: string, root: any, reopen: boolean): Promise<string[]> {
  if (!root?.decompose || root.parent_slug) return []
  // A terminal root must not reopen or dispatch its subsystems.
  if (TERMINAL.has(root.phase)) return []
  const blocks = subsystemBlocks(root)
  const reopened: string[] = []
  let escalated = false
  for (const sub of root.subsystems || []) {
    const slug = childSlug(root, sub)
    const child = await readState(dir, slug)
    if (!child) continue
    const ids = blocks.filter((b: any) => subsystemMatches({ ...sub, slug }, b.name)).map((b: any) => b.finding_id)
    if (ids.length) {
      const fresh = !child.acceptance_blocked_by_parent
      child.acceptance_blocked_by_parent = ids[0]
      child.parent_blocks = ids
      // The subsystem must see what the parent rejected, not just an id.
      child.parent_block_findings = (root.open_findings || [])
        .filter((f: any) => ids.includes(f.id))
        .map((f: any) => ({
          id: f.id,
          severity: f.severity,
          category: f.category,
          claim: f.claim,
          counterexample: f.counterexample || "",
          suggested_direction: f.suggested_direction || "",
          artifact_ref: f.artifact_ref || "",
          root_round: root.round,
        }))
      if (fresh) child.parent_block_round = child.round
      // Reopen an accepted subsystem the root rejected so it can rework (bounded, then escalate).
      if (reopen && isAcceptedTerminal(child.phase)) {
        const rejectCount = (child.parent_reject_count || 0) + 1
        child.parent_reject_count = rejectCount
        if (rejectCount > 2) {
          addEscalation(root, { requirement_id: child.slug, kind: "subsystem", reason: `subsystem ${child.slug} rejected by the parent ${rejectCount} times` })
          escalated = true
        } else {
          child.phase = "designing"
          child.dispatch = null
          child.paused = false
          child.stop_reason = null
          // The rework starts now: acceptance waits for a round after this one.
          child.parent_block_round = child.round
          reopened.push(child.slug)
        }
      }
    } else if (child.acceptance_blocked_by_parent) {
      child.acceptance_blocked_by_parent = null
      child.parent_blocks = []
      child.parent_block_findings = []
      child.parent_block_round = null
    } else {
      continue
    }
    await saveState(dir, child)
  }
  if (reopened.length) {
    // The root must see reopened subsystems as in progress, not stale accepted phases.
    root.children = await buildChildren(dir, root)
    root.waiting_on = waitingOn(root)
  }
  if (escalated) await notifyEscalations(dir, root)
  return reopened
}

function mergeTraceability(existing: any[], incoming: any[]) {
  const map = new Map<string, any>()
  for (const t of [...(existing || []), ...(incoming || [])]) {
    if (!t?.system_req) continue
    const e = map.get(t.system_req) || { system_req: t.system_req, subsystems: [], subsystem_reqs: [] }
    e.subsystems = Array.from(new Set([...(e.subsystems || []), ...(t.subsystems || [])]))
    e.subsystem_reqs = Array.from(new Set([...(e.subsystem_reqs || []), ...(t.subsystem_reqs || [])]))
    map.set(t.system_req, e)
  }
  return [...map.values()]
}

// The Architect writes this next to its design so decomposition can be ingested.
function decompositionFile(dir: string, slug: string) {
  return path.join(designDir(dir, slug), "decomposition.json")
}

export async function readDecompositionManifest(dir: string, slug: string) {
  try {
    return JSON.parse(await fs.readFile(decompositionFile(dir, slug), "utf8"))
  } catch {
    return null
  }
}

// The decomposition fields the root state and interface gate depend on. The same
// signature is computed from a manifest and from an ingested state, so a later
// edit to decomposition.json can be detected without trusting file mtime.
function decompositionSignature(value: any) {
  const manifest = value?.subsystems || value?.interfaces || value?.traceability
    ? value
    : {
        version: value?.decomposition_version,
        max_parallel: value?.max_parallel,
        subsystems: value?.subsystems,
        interfaces: value?.interfaces,
        traceability: value?.traceability,
      }
  return digest(JSON.stringify({
    version: manifest?.version ?? manifest?.decomposition_version ?? null,
    max_parallel: manifest?.max_parallel ?? null,
    subsystems: (manifest?.subsystems || []).map((s: any) => ({
      name: s?.name,
      depends_on: s?.depends_on || [],
      provides: s?.provides || [],
      requires: s?.requires || [],
      domains: s?.domains || [],
      requirements: (s?.requirements || []).map((r: any) => ({
        id: r?.id,
        priority: r?.priority,
        system_reqs: r?.system_reqs || [],
      })),
    })),
    interfaces: manifest?.interfaces || [],
    traceability: manifest?.traceability || [],
  }))
}

// Structural validation shared by the tool and the automatic path (caller holds the lock).
export function validateDecomposition(state: any, slug: string, manifest: any) {
  const problems: string[] = []
  if (!manifest || typeof manifest !== "object") return { problems: ["manifest is not an object"] }
  if (manifest.system_slug && slugify(manifest.system_slug) !== slug) problems.push(`manifest.system_slug '${manifest.system_slug}' does not match run '${slug}'`)
  const established = state.subsystems || []
  if (established.length > 0) {
    if (Number(manifest.version) !== Number(state.decomposition_version)) problems.push("a decomposition is already established at a different version")
    else {
      // A re-ingest cannot drop an existing subsystem or add one mid-effort.
      const before = new Set<string>(established.map((s: any) => s.name))
      const after = new Set<string>((Array.isArray(manifest.subsystems) ? manifest.subsystems : []).map((s: any) => s?.name))
      const dropped = [...before].filter((n) => !after.has(n))
      const added = [...after].filter((n) => !before.has(n))
      if (dropped.length || added.length) {
        problems.push(
          `a re-ingest of version ${state.decomposition_version} must keep the established subsystems` +
            `${dropped.length ? ` (dropped: ${dropped.join(", ")})` : ""}${added.length ? ` (added: ${added.join(", ")})` : ""}`,
        )
      }
    }
  }
  const items = state.requirements?.items || []
  const systemReqs = items.filter((r: any) => r.priority === "must" || r.priority === "should").map((r: any) => r.id)
  const allReqs = items.map((r: any) => r.id)
  problems.push(...manifestProblems(manifest, systemReqs, allReqs))
  return { problems }
}

// Recompute a root's decomposition readiness from the manifest on disk.
export async function refreshDecomposition(dir: string, slug: string) {
  return withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    if (!state || !state.decompose) return state
    const manifest = await readDecompositionManifest(dir, slug)

    // An established decomposition is immutable in shape but the file can be
    // amended by the Architect (the Foundry codegen.api case). Surface the drift
    // instead of leaving the hand-off on a stale interface set.
    if ((state.subsystems || []).length > 0) {
      const stateSig = state.decomposition_digest || decompositionSignature(state)
      const manifestSig = manifest ? decompositionSignature(manifest) : null
      const drift = !manifest || stateSig !== manifestSig
      const changed =
        drift !== (state.decomposition_drift === true) ||
        (drift && !state.decomposition_error) ||
        (!drift && state.decomposition_digest == null)
      if (changed) {
        state.decomposition_drift = drift
        state.decomposition_error = drift
          ? (manifest
              ? "decomposition.json changed since ingest; call design_decompose to re-ingest"
              : "decomposition.json is missing or unreadable; call design_decompose to re-ingest")
          : null
        if (!drift && state.decomposition_digest == null) state.decomposition_digest = manifestSig
        await saveState(dir, state)
      }
      return state
    }

    if (state.phase !== "awaiting_decomposition") return state
    const { problems } = manifest ? validateDecomposition(state, slug, manifest) : { problems: ["the Architect has not written decomposition.json"] }
    const ready = !!manifest && problems.length === 0
    if (ready !== (state.decomposition_ready === true) || JSON.stringify(problems) !== JSON.stringify(state.decomposition_error || null)) {
      state.decomposition_ready = ready
      state.decomposition_error = ready ? null : problems
      await saveState(dir, state)
    }
    return state
  })
}

// Create the subsystem runs and persist the root (caller starts the pump).
export async function ingestDecomposition(dir: string, slug: string, state: any, manifest: any, existing: boolean) {
  const subs = (manifest.subsystems || []).map((s: any) => ({ ...s, slug: `${slugify(slug)}--${slugify(s.name)}` }))
  // Before anything is created: a subsystem run whose state file is damaged is never written over.
  for (const s of subs) {
    if (await readState(dir, s.slug)) continue
    const damage = await stateDamage(dir, s.slug)
    if (damage) throw new Error(`Subsystem run '${s.slug}' has a damaged state file (${damage.file}: ${damage.reason}). It was left as it is; move it aside before decomposing.`)
  }
  // Subsystem runs live next to their root (which may be under a nested root).
  const siblingsDir = path.dirname(designDir(dir, slug))
  for (const s of subs) {
    const childExisting = await readState(dir, s.slug)
    if (childExisting) continue // idempotent: never mutate a started child
    const child = newState(s.slug, s.title || s.name, undefined, s.mode)
    // A subsystem inherits the root's budget tier and per-run settings unless the manifest names a mode.
    if (s.mode) child.preset = s.mode
    else {
      child.budgets = { ...state.budgets }
      child.preset = state.preset || null
    }
    child.models = { ...(state.models || {}) }
    child.shellPolicy = state.shellPolicy || null
    child.allowAccepted = state.allowAccepted !== false
    child.watchdog_ms = state.watchdog_ms ?? null
    child.parent_slug = slug
    child.effort = slug
    child.namespace = s.namespace
    child.domains = s.domains || []
    child.coverage.required = s.domains?.length ? [...s.domains] : [...REQUIRED_DIMENSIONS]
    child.coverage.gaps = [...child.coverage.required]
    child.phase = "designing"
    child.requirements.frozen = true
    child.requirements.items = (s.requirements || []).map((r: any) => ({
      id: r.id,
      text: r.text || "",
      priority: r.priority || "must",
      acceptance: r.acceptance || "",
      status: "open",
      system_reqs: r.system_reqs || [],
    }))
    const cdir = path.join(siblingsDir, s.slug)
    await fs.mkdir(path.join(cdir, ".crucible", "verdicts"), { recursive: true })
    await fs.mkdir(path.join(cdir, ".crucible", "responses"), { recursive: true })
    await fs.mkdir(path.join(cdir, ".crucible", "evidence"), { recursive: true })
    await fs.writeFile(path.join(cdir, "00-brief.md"), `# Subsystem: ${s.title || s.name}\n\nParent: ${slug}\n\n${s.boundary || ""}\n`)
    await writeRequirements(dir, child)
    await saveState(dir, child)
  }
  state.subsystems = subs
  state.decomposition_version = manifest.version
  state.traceability = mergeTraceability(existing ? state.traceability || [] : [], manifest.traceability || [])
  // A re-ingest of the same version replaces the declared interfaces.
  state.interfaces = Array.isArray(manifest.interfaces) ? manifest.interfaces : []
  state.decomposition_digest = decompositionSignature(manifest)
  state.decomposition_drift = false
  state.decomposition_error = null
  // A configured max_parallel must survive a manifest that omits it.
  if (manifest.max_parallel != null) state.max_parallel = Number(manifest.max_parallel)
  state.children = await buildChildren(dir, state)
  state.waiting_on = waitingOn(state)
  await applyRootGuards(dir, state)
  // Persist the accepted manifest next to the design for auditability.
  await writeJsonAtomic(decompositionFile(dir, slug), manifest)
  state.decomposition_ready = false
  state.decomposition_error = null
  if (!existing) {
    // Integration rounds start here: fresh round budget and convergence evidence.
    state.integration_base_round = state.round
    state.rounds_without_new_gate = 0
    state.gate_stall_streak = 0
  }
  // The first ingest ends the decomposition hold; a re-ingest never rewinds a mid-round root.
  if (!existing || state.phase === "awaiting_decomposition") state.phase = "designing"
  await saveState(dir, state)
  return subs
}

// Open a clean decompose root's decomposition hold: auto-ingest a valid manifest, else put it to the user.
export async function holdForDecomposition(dir: string, slug: string, state: any): Promise<boolean> {
  const rel = relDesignDir(dir, slug)
  const manifest = await readDecompositionManifest(dir, slug)
  const { problems: manifestIssues } = manifest ? validateDecomposition(state, slug, manifest) : { problems: ["the Architect has not written decomposition.json"] }
  if (manifest && manifestIssues.length === 0 && (state.decomposition_mode || "confirm") === "auto") {
    // Fully automatic: ingest without asking (the caller pumps the children after saving).
    await ingestDecomposition(dir, slug, state, manifest, false)
    return true
  } else if (manifest && manifestIssues.length === 0) {
    state.phase = "awaiting_decomposition"
    state.decomposition_ready = true
    state.decomposition_error = null
    await notify(dir, `Crucible ${state.slug}: decomposition ready — awaiting your approval`, "warning")
    await promptReferee(
      dir,
      state.session_id,
      `Crucible run '${state.slug}' has written ${rel}/decomposition.json and is holding in awaiting_decomposition. Read the design, then call the \`question\` tool NOW (do not only describe it) with options Approve / Edit / Cancel. On approval call design_decompose with { slug: "${state.slug}" } (it ingests decomposition.json). If I cancel, leave the run in awaiting_decomposition.`,
    )
  } else {
    state.phase = "awaiting_decomposition"
    state.decomposition_ready = false
    state.decomposition_error = manifestIssues
    await notify(dir, `Crucible ${state.slug}: decomposition needs a manifest (${manifestIssues[0] || "not written"})`, "warning")
    await promptReferee(
      dir,
      state.session_id,
      `Crucible run '${state.slug}' is holding in awaiting_decomposition but no valid decomposition.json is present (${manifestIssues[0] || "not written"}). Draft ${rel}/decomposition.json from the design, then call the \`question\` tool NOW (Approve / Edit / Cancel) before calling design_decompose with { slug: "${state.slug}" }.`,
    )
  }
  return false
}

export async function rootLooseEnds(dir: string, root: any) {
  const kids = await Promise.all(root.subsystems.map((s: any) => readState(dir, childSlug(root, s)).catch(() => null)))
  return kids.filter(Boolean).flatMap((c: any) => looseEnds(c))
}
