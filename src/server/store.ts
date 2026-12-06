// Persistence: run state files, the session registry, slug resolution, and the design-directory layout.

import * as fs from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { existsSync, statSync } from "node:fs"
import * as path from "node:path"
import { CONSTRAINTS_FILE, REQUIRED_DIMENSIONS, SCHEMA_VERSION, budgetsFor, childSlug, normalizeSlug, nowIso, renderRequirements, withinDir } from "../core.ts"
import { designDir, designRoots, registryFile, stateFile } from "../paths.ts"
import { lockKey, withLock } from "./state"

// The run's two append-only logs, kept apart from state.json (which is read on every call) and
// rotated at LOG_MAX_BYTES so neither grows for as long as a run lasts.
const LOG_MAX_BYTES = 1024 * 1024
export function refusalsFile(dir: string, slug: string): string {
  return path.join(designDir(dir, slug), ".crucible", "refusals.jsonl")
}
// Every shell command a dispatched agent ran: the command, its exit status, and whether that
// status is the check's own. Metadata only; it gates nothing.
export function commandsFile(dir: string, slug: string): string {
  return path.join(designDir(dir, slug), ".crucible", "commands.jsonl")
}
async function appendJsonl(file: string, value: Record<string, unknown>): Promise<void> {
  try {
    const line = JSON.stringify({ at: nowIso(), ...value }) + "\n"
    await fs.mkdir(path.dirname(file), { recursive: true })
    const size = await fs.stat(file).then((st) => st.size, () => 0)
    if (size > LOG_MAX_BYTES) await fs.rename(file, `${file}.1`).catch(() => {})
    await fs.appendFile(file, line)
  } catch {
    // a log is for reading after the run; it must never fail the call it describes
  }
}
async function readJsonl(file: string): Promise<any[]> {
  const lines = async (name: string) =>
    (await fs.readFile(name, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)]
        } catch {
          return []
        }
      })
  // The rotated file first, then the live one, so a rotation does not reset a count.
  return [...(await lines(`${file}.1`)), ...(await lines(file))]
}
// Tool calls the plugin turned away: a design_* refusal, or one of the plugin's own guards.
export const appendRefusal = (dir: string, slug: string, refusal: Record<string, unknown>) => appendJsonl(refusalsFile(dir, slug), refusal)
export const readRefusals = (dir: string, slug: string) => readJsonl(refusalsFile(dir, slug))
export const appendCommand = (dir: string, slug: string, command: Record<string, unknown>) => appendJsonl(commandsFile(dir, slug), command)
export const readCommands = (dir: string, slug: string) => readJsonl(commandsFile(dir, slug))

async function readJson(file: string, fallback: any) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch {
    return fallback
  }
}

// A directory's entry is flushed like a file's contents, where the system allows it (a rename that
// is not flushed can be lost with the power, leaving the old name or an empty file behind).
async function flushDirectory(directory: string) {
  let handle: FileHandle | null = null
  try {
    handle = await fs.open(directory, "r")
    await handle.sync()
  } catch {
    // not every filesystem syncs directories
  } finally {
    await handle?.close().catch(() => {})
  }
}

export async function writeJsonAtomic(file: string, value: any) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`
  let handle: FileHandle | null = null
  try {
    handle = await fs.open(tmp, "w")
    await handle.writeFile(JSON.stringify(value, null, 2))
    // Flushed before it takes the name: after a rename alone, a power loss can leave it empty.
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(tmp, file)
    await flushDirectory(path.dirname(file))
  } catch (error) {
    await handle?.close().catch(() => {})
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

function migrate(state: any) {
  if (!state || typeof state !== "object") return state
  state.requirements = state.requirements || { version: 1, frozen: false, items: [] }
  state.requirements.items = state.requirements.items || []
  state.decisions = state.decisions || []
  state.evidence = state.evidence || []
  state.open_findings = state.open_findings || []
  state.verdicts = state.verdicts || {}
  state.responses = state.responses || {}
  state.history = state.history || []
  state.managed_sessions = state.managed_sessions || []
  state.residual = state.residual || []
  state.coverage = state.coverage || {}
  state.coverage.required = state.coverage.required || [...REQUIRED_DIMENSIONS]
  state.coverage.examined = state.coverage.examined || []
  state.coverage.gaps = state.coverage.gaps || [...REQUIRED_DIMENSIONS]
  state.budgets = state.budgets || budgetsFor(undefined)
  state.phase = state.phase || "eliciting"
  state.round = state.round || 0
  state.design_revision = state.design_revision || "v0"
  state.paused = state.paused === true
  state.dispatch_error_count = state.dispatch_error_count || 0
  state.rounds_without_new_gate = state.rounds_without_new_gate || 0
  state.gate_stall_streak = state.gate_stall_streak || 0
  state.spec_lines = state.spec_lines || 0
  state.stall_count = state.stall_count || 0
  state.sessions = state.sessions || {}
  state.decompose = state.decompose === true
  state.parent_slug = state.parent_slug || null
  state.subsystems = state.subsystems || []
  state.namespace = state.namespace || null
  state.traceability = state.traceability || []
  state.interfaces = state.interfaces || []
  state.interface_gaps = state.interface_gaps || []
  state.interface_blocked = state.interface_blocked === true
  state.domains = state.domains || []
  state.watchdog_ms = state.watchdog_ms ?? null
  state.waiting_on = state.waiting_on || []
  state.children = state.children || []
  state.effort = state.effort || state.slug
  state.acceptance_blocked_by_parent = state.acceptance_blocked_by_parent || null
  state.parent_blocks = state.parent_blocks || []
  state.parent_block_findings = state.parent_block_findings || []
  state.parent_block_round = state.parent_block_round ?? null
  state.parent_reject_count = state.parent_reject_count || 0
  state.decomposition_version = state.decomposition_version ?? null
  state.decomposition_mode = state.decomposition_mode || "confirm"
  state.decomposition_ready = state.decomposition_ready === true
  state.decomposition_error = state.decomposition_error ?? null
  state.integration_base_round = state.integration_base_round ?? null
  state.max_parallel = state.max_parallel ?? null
  state.traceability_blocked = state.traceability_blocked === true
  state.preset = state.preset || null
  state.models = state.models || {}
  state.shellPolicy = state.shellPolicy || null
  state.allowAccepted = state.allowAccepted !== false
  state.escalation = state.escalation ?? null
  state.escalations = state.escalations || (state.escalation ? [state.escalation] : [])
  state.risks = state.risks || []
  state.adjudications = state.adjudications || {}
  // v5: adjudications are scoped to the round they were made in.
  for (const [id, a] of Object.entries(state.adjudications)) {
    if (typeof a === "string") state.adjudications[id] = { decision: a, round: state.round }
  }
  state.escalation_notified = state.escalation_notified === true
  state.spec_over_notified = state.spec_over_notified === true
  state.paused_reason = state.paused_reason ?? null
  state.stopped_from = state.stopped_from ?? null
  state.stop_reason = state.stop_reason ?? null
  state.session_policy = state.session_policy || {}
  state.verify = state.verify ?? null
  state.notes = state.notes || ""
  state.schema_version = SCHEMA_VERSION
  return state
}

export async function readState(dir: string, slug: string) {
  const file = stateFile(dir, slug)
  let raw: string
  try {
    raw = await fs.readFile(file, "utf8")
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    return migrate(parsed)
  } catch {
    // Left where it is and reported (stateDamage). It used to be renamed away here, on the first
    // read, and with the file the run vanished from every listing.
    return null
  }
}

// A run whose state file is there but cannot be read: the file, and what is wrong with it. Null for
// a run whose state is readable, and for one that is not on disk at all.
export async function stateDamage(dir: string, slug: string): Promise<{ file: string; reason: string } | null> {
  const file = stateFile(dir, slug)
  let raw: string
  try {
    raw = await fs.readFile(file, "utf8")
  } catch {
    return null
  }
  if (await readState(dir, slug)) return null
  if (!raw.trim()) return { file, reason: "the file is empty" }
  try {
    JSON.parse(raw)
    return { file, reason: "the file is not a run state" }
  } catch (error: any) {
    return { file, reason: `not valid JSON (${String(error?.message || error).slice(0, 160)})` }
  }
}

export async function saveState(dir: string, state: any) {
  state.updated_at = nowIso()
  await writeJsonAtomic(stateFile(dir, state.slug), state)
}

export async function writeRequirements(dir: string, state: any) {
  await fs.writeFile(path.join(designDir(dir, state.slug), "01-requirements.md"), renderRequirements(state))
}

// Total lines of the design's Markdown (budget; excludes the review log and open issues).
export async function specSize(dir: string, slug: string) {
  const lines = (text: string) => (text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0))
  let total = 0
  const walk = async (base: string, top: boolean) => {
    let entries: any[]
    try {
      entries = await fs.readdir(base, { withFileTypes: true })
    } catch {
      return // no design dir yet
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue
      const full = path.join(base, e.name)
      if (e.isDirectory()) {
        await walk(full, false)
        continue
      }
      if (!e.name.endsWith(".md")) continue
      if (top && (e.name === "07-review-log.md" || e.name === "08-open-issues.md")) continue
      try {
        total += lines(await fs.readFile(full, "utf8"))
      } catch {
      }
    }
  }
  await walk(designDir(dir, slug), true)
  return total
}

// A file named inside an artifact_ref: `03-architecture.md#x`, `04-decisions.md D-031`, a path.
const FILE_TOKEN = /[A-Za-z0-9_@.][\w@./-]*\.[A-Za-z0-9]{1,8}\b/g

// The text a constraint_ref is checked against: the run's constraints document and, for a subsystem,
// its root's as well (a constraint on the system binds its parts, just as a subsystem's finding may
// cite the root's requirements). Null when neither is written. What it defines is core's to say.
export async function constraintsDoc(dir: string, slug: string, parentSlug?: string | null): Promise<string | null> {
  const texts: string[] = []
  for (const run of [slug, parentSlug]) {
    if (!run) continue
    try {
      texts.push(await fs.readFile(path.join(designDir(dir, run), CONSTRAINTS_FILE), "utf8"))
    } catch {
      // not written: nothing to check against there
    }
  }
  return texts.length ? texts.join("\n") : null
}

// A file that an artifact_ref names, with or without an extension ("Makefile", "Dockerfile").
function* refCandidates(ref: string): Generator<string> {
  yield* String(ref || "").match(FILE_TOKEN) || []
  // No token with an extension: try the first word of each `;`-separated part, cut at a section mark.
  for (const part of String(ref || "").split(/[;]/)) {
    const word = part.replace(/[#§].*$/, "").trim().split(/\s+/)[0]
    if (word && !word.includes(".")) yield word
  }
}

// Whether a finding's artifact_ref names a file that exists. Deliberately lenient about shape, since
// agents write `03-architecture.md §2`, several files joined by `;`, or a sibling subsystem's path:
// the ref passes when any file it names resolves under the run directory, its design root (where
// sibling subsystems live), or the project. A ref naming nothing that exists is not a citation.
export function artifactRefResolves(dir: string, slug: string, ref: string): boolean {
  const runDir = designDir(dir, slug)
  for (const token of refCandidates(ref)) {
    for (const base of [runDir, path.dirname(runDir), dir]) {
      const file = path.resolve(base, token)
      if (!withinDir(file, dir)) continue
      try {
        if (statSync(file).isFile()) return true
      } catch {
        // not there; try the next base
      }
    }
  }
  return false
}

function normalizeRegistryEntry(entry: any) {
  if (!entry || typeof entry !== "object") return { current: null as string | null, runs: {} as Record<string, any> }
  if (entry.runs) return { current: entry.current || null, runs: entry.runs }
  if (entry.slug) return { current: entry.slug, runs: { [entry.slug]: { dir: entry.dir, at: entry.at } } }
  return { current: null, runs: {} as Record<string, any> }
}

export async function bindSession(dir: string, sessionID: string | undefined, slug: string) {
  if (!sessionID) return
  await withLock("@registry", async () => {
    const reg = await readJson(registryFile(), {})
    const entry = normalizeRegistryEntry(reg[sessionID])
    entry.runs[slug] = { dir, at: nowIso() }
    entry.current = slug
    reg[sessionID] = entry
    await writeJsonAtomic(registryFile(), reg)
  })
}

async function sessionRuns(sessionID: string | undefined) {
  if (!sessionID) return [] as any[]
  const reg = await readJson(registryFile(), {})
  const entry = normalizeRegistryEntry(reg?.[sessionID])
  return Object.entries(entry.runs).map(([slug, meta]: [string, any]) => ({ slug, dir: meta?.dir, at: meta?.at }))
}

function sameDir(a: string | undefined, b: string) {
  return !a || path.resolve(a) === path.resolve(b)
}

// The session's bound runs that live in this worktree.
export async function boundRunsIn(dir: string, sessionID: string | undefined) {
  return (await sessionRuns(sessionID)).filter((r: any) => sameDir(r.dir, dir))
}

// The effort containing a run: its root plus every subsystem of that root.
async function effortSlugs(dir: string, seedSlug: string) {
  const seed = await readState(dir, seedSlug)
  if (!seed) return [seedSlug]
  const rootSlug = seed.parent_slug || seed.slug
  const root = seed.parent_slug ? (await readState(dir, rootSlug)) || seed : seed
  const out = new Set<string>([rootSlug])
  for (const sub of root.subsystems || []) out.add(childSlug(root, sub))
  return [...out]
}

// Every effort touched by this session (a bound root, or a bound subsystem's root).
async function sessionEffortSlugs(dir: string, sessionID: string | undefined) {
  const out = new Set<string>()
  for (const r of await boundRunsIn(dir, sessionID)) {
    for (const s of await effortSlugs(dir, r.slug)) out.add(s)
  }
  return [...out]
}

// Every run with state in this worktree's design roots.
export async function worktreeSlugs(dir: string) {
  const out = new Set<string>()
  for (const root of designRoots(dir)) {
    try {
      for (const name of await fs.readdir(root)) {
        if (existsSync(path.join(root, name, ".crucible", "state.json"))) out.add(name)
      }
    } catch {
    }
  }
  return [...out]
}

// Whether a registry run's state is gone for good. A worktree that is not there at all (a
// detached disk, a removed checkout, an unmounted share) is unavailable, not empty: its bindings
// are kept, so they still resolve when it comes back.
function runGone(meta: any, slug: string): boolean {
  if (!meta?.dir) return true
  if (!existsSync(meta.dir)) return false
  return !existsSync(stateFile(meta.dir, slug))
}

// Drop registry entries for runs whose state is gone, so the registry (read on every tool call of
// the Referee's session) does not grow with every run ever started. Idempotent; run at each recovery.
export async function pruneRegistry() {
  await withLock("@registry", async () => {
    const file = registryFile()
    const reg = await readJson(file, {})
    let changed = false
    for (const [sessionID, raw] of Object.entries(reg || {})) {
      const entry = normalizeRegistryEntry(raw)
      const live = Object.fromEntries(Object.entries(entry.runs).filter(([slug, meta]: [string, any]) => !runGone(meta, slug)))
      if (Object.keys(live).length !== Object.keys(entry.runs).length) {
        changed = true
        if (!Object.keys(live).length) {
          delete reg[sessionID]
          continue
        }
        reg[sessionID] = { current: live[entry.current as string] ? entry.current : Object.keys(live)[0], runs: live }
      }
    }
    if (changed) await writeJsonAtomic(file, reg)
  })
}

// Runs recorded in the registry, restricted to one worktree.
export async function registryRuns(dir: string) {
  const reg = await readJson(registryFile(), {})
  const seen = new Map<string, any>()
  for (const entry of Object.values(reg || {}) as any[]) {
    const norm = normalizeRegistryEntry(entry)
    for (const [slug, meta] of Object.entries(norm.runs) as [string, any][]) {
      if (!meta?.dir || !sameDir(meta.dir, dir)) continue
      if (!seen.has(slug)) seen.set(slug, { slug, dir: meta.dir, at: meta?.at })
    }
  }
  return [...seen.values()]
}

export async function resolveSlug(dir: string, explicit: string | undefined, sessionID: string | undefined) {
  if (explicit) return normalizeSlug(explicit)
  const reg = await readJson(registryFile(), {})
  const entry = normalizeRegistryEntry(reg?.[sessionID || ""])
  // Prefer the current run, but skip a stale pointer and fall back to a bound run whose state exists.
  const candidates = [entry.current, ...Object.keys(entry.runs)].filter(Boolean) as string[]
  for (const slug of candidates) {
    const meta = entry.runs[slug]
    if (meta?.dir && dir && !sameDir(meta.dir, dir)) continue
    if (await readState(dir, slug)) return slug
  }
  return null
}

// For mutations: require an explicit slug when the session has several runs.
export async function resolveSlugStrict(dir: string, explicit: string | undefined, sessionID: string | undefined) {
  if (explicit) return normalizeSlug(explicit)
  const runs: any[] = []
  for (const r of await boundRunsIn(dir, sessionID)) {
    if (await readState(dir, r.slug)) runs.push(r)
  }
  if (runs.length === 0) return null
  if (runs.length === 1) return runs[0].slug
  throw new Error(`Multiple Crucible runs are bound to this session (${runs.map((r: any) => r.slug).join(", ")}). Pass an explicit slug.`)
}

export async function requireState(dir: string, explicit: string | undefined, sessionID: string | undefined) {
  const slug = await resolveSlug(dir, explicit, sessionID)
  if (!slug) throw new Error("No active Crucible run for this session. Call design_start first.")
  const state = await readState(dir, slug)
  if (!state) throw await unreadableState(dir, slug)
  return { slug, state }
}

// What to say when a run's state cannot be read. A damaged file is named, with what is wrong with
// it: nothing else will say so, and the run must not look as if it had simply gone.
export async function unreadableState(dir: string, slug: string): Promise<Error> {
  const damage = await stateDamage(dir, slug)
  if (damage) {
    return new Error(
      `The state of run '${slug}' is damaged and was left as it is (${damage.file}: ${damage.reason}). Its design files are intact and design_list shows it as damaged; move that file aside to start a run under this slug again.`,
    )
  }
  return new Error(`No run state found for slug '${slug}'.`)
}

// One lock per effort (root plus children), so there is no lock nesting.
function effortOf(state: any) {
  return (state && state.effort) || (state && state.slug) || null
}

export async function lockForRun(dir: string, slug: string) {
  const state = await readState(dir, slug) // unlocked read of an immutable field
  return lockKey(dir, "@effort:" + (effortOf(state) || slug))
}

// Lookup scope: the named run's effort plus this session's; an unbound session sees the worktree.
export async function lookupSlugs(dir: string, sessionID: string | undefined, explicit?: string) {
  const out = new Set<string>(await sessionEffortSlugs(dir, sessionID))
  if (explicit) for (const s of await effortSlugs(dir, normalizeSlug(explicit))) out.add(s)
  if (out.size === 0) for (const s of await worktreeSlugs(dir)) out.add(s)
  return out
}
