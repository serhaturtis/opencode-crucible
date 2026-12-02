// Pure run grouping and sidebar visibility. Kept apart from tui.ts so it can be tested
// without the OpenTUI runtime. Nothing here reads or writes design files.
import { ACCEPTED_TERMINAL, TERMINAL, allEscalations, isGating, isPendingEscalation, isSettled } from "./shared.ts"

export { TERMINAL }

export type Run = { slug: string; state: any; mtime: number; damaged?: boolean }

// A run whose state file is there but cannot be read. It stays in the sidebar as damaged: the
// file is kept where it is (the server never writes over it), and a run that quietly vanished
// would leave its design directory unexplained.
export function damagedRun(slug: string, mtime = 0): Run {
  return { slug, state: { slug, phase: "damaged", round: 0, design_revision: "?", open_findings: [], escalations: [], paused: false }, mtime, damaged: true }
}

export type Effort = {
  root: string
  runs: Run[]
  rootRun: Run | undefined
  mtime: number
}

export type Visibility = Record<string, "show" | "hide">

export const escalations = allEscalations

// "Needs you" means the Referee question was actually delivered, not merely that a
// decision may be required. An undelivered escalation is retried by the server.
export function needsYou(s: any): boolean {
  return escalations(s).some((e: any) => isPendingEscalation(e) && e?.notified === true)
}

export function deliveryPending(s: any): boolean {
  return escalations(s).some((e: any) => isPendingEscalation(e) && e?.notified !== true)
}

export function isTerminal(run: Run) {
  return TERMINAL.has(run.state?.phase)
}

// The inactivity window the plugin is actually enforcing. It persists the larger
// tool window in the dispatch, so the badge does not call a run stalled early.
export function inactivityWindow(state: any, fallback: number) {
  const dispatch = Number(state?.dispatch?.watchdog_ms)
  if (Number.isFinite(dispatch) && dispatch > 0) return dispatch
  const run = Number(state?.watchdog_ms)
  if (Number.isFinite(run) && run > 0) return run
  return fallback
}

// A decomposition is one effort: root run plus its subsystem runs. A child whose root
// state is missing still groups under the parent slug it names.
export function groupEfforts(runs: Run[]): Effort[] {
  const byRoot = new Map<string, Effort>()
  for (const run of runs) {
    const root = String(run.state?.parent_slug || run.slug)
    let effort = byRoot.get(root)
    if (!effort) {
      effort = { root, runs: [], rootRun: undefined, mtime: 0 }
      byRoot.set(root, effort)
    }
    effort.runs.push(run)
    if (run.slug === root) effort.rootRun = run
    effort.mtime = Math.max(effort.mtime, run.mtime)
  }
  for (const effort of byRoot.values()) {
    effort.runs.sort((a, b) => {
      if (a.slug === effort.root) return -1
      if (b.slug === effort.root) return 1
      return b.mtime - a.mtime
    })
  }
  return [...byRoot.values()]
}

// The run that best represents an effort: something needing the user, else something
// still running, else the root, else any child.
export function effortLead(effort: Effort): Run {
  return (
    effort.runs.find((r) => needsYou(r.state)) ||
    effort.runs.find((r) => deliveryPending(r.state)) ||
    effort.runs.find((r) => !isTerminal(r)) ||
    effort.rootRun ||
    effort.runs[0]
  )
}

// Current effort first, then delivered questions, then undelivered questions, then the
// most recently touched. An undelivered question still needs the user to look at it.
export function sortEfforts(efforts: Effort[], currentSlug: string | null): Effort[] {
  const rank = (effort: Effort) => {
    if (currentSlug && effort.runs.some((r) => r.slug === currentSlug)) return 0
    if (effort.runs.some((r) => needsYou(r.state))) return 1
    if (effort.runs.some((r) => deliveryPending(r.state))) return 2
    return 3
  }
  return [...efforts].sort((a, b) => rank(a) - rank(b) || b.mtime - a.mtime)
}

export function currentEffort(efforts: Effort[], currentSlug: string | null): Effort | undefined {
  if (!currentSlug) return
  return efforts.find((e) => e.runs.some((r) => r.slug === currentSlug))
}

// Declared subsystems count even before their state files exist; live means started
// and not terminal.
export function subsystemCounts(effort: Effort) {
  const declared = Array.isArray(effort.rootRun?.state?.subsystems) ? effort.rootRun.state.subsystems.length : 0
  const started = effort.runs.length - (effort.rootRun ? 1 : 0)
  return {
    total: Math.max(declared, started),
    live: effort.runs.filter((r) => r.slug !== effort.root && !isTerminal(r)).length,
  }
}

// Auto: the current effort and any effort with live work are shown, settled efforts are
// hidden. An explicit show/hide from the manager always wins, so an old design can be
// brought back without touching its files.
export function isVisible(effort: Effort, currentSlug: string | null, prefs: Visibility): boolean {
  const pref = prefs[effort.root]
  if (pref === "hide") return false
  if (pref === "show") return true
  if (currentSlug && effort.runs.some((r) => r.slug === currentSlug)) return true
  return effort.runs.some((r) => !isTerminal(r) || needsYou(r.state) || deliveryPending(r.state))
}

export function partitionEfforts(efforts: Effort[], currentSlug: string | null, prefs: Visibility) {
  const sorted = sortEfforts(efforts, currentSlug)
  const visible = sorted.filter((effort) => isVisible(effort, currentSlug, prefs))
  return { visible, hidden: sorted.length - visible.length }
}

// "root--child" -> "child" for the compact sidebar.
export function shortName(effort: Effort, slug: string) {
  const prefix = `${effort.root}--`
  return slug.startsWith(prefix) ? slug.slice(prefix.length) : slug
}

// The dash-delimited prefix every one of the given slugs shares, with a trailing dash: "" when
// there is nothing shared. Each slug keeps at least one token of its own.
export function commonPrefix(slugs: string[]): string {
  if (slugs.length < 2) return ""
  const tokens = slugs.map((s) => String(s).split("-"))
  const shared: string[] = []
  for (let i = 0; ; i++) {
    const head = tokens[0][i]
    if (head === undefined || tokens.some((t) => t.length <= i + 1 || t[i] !== head)) break
    shared.push(head)
  }
  return shared.length ? `${shared.join("-")}-` : ""
}

// A narrow-sidebar label: the child name for a subsystem, without the version suffix and without
// the prefix the worktree's designs share. Among siblings app-*, "app-a-v0-1" reads "a", and the
// bare versioned root keeps its name ("app-v0-1" -> "app"). With `keepVersion` the suffix stays.
export function displayName(slug: string, strip = "", keepVersion = false) {
  const full = String(slug || "")
  let name = full
  const child = name.lastIndexOf("--")
  if (child >= 0) name = name.slice(child + 2)
  else if (strip && name.startsWith(strip)) name = name.slice(strip.length)
  if (!keepVersion) {
    // A version suffix at the end, with or without its dash (the strip above may have taken the dash).
    name = name.replace(/(?:^|-)v\d+(?:[.-]\d+)*$/, "")
  }
  return name || full.replace(/-v\d+(?:[.-]\d+)*$/, "")
}

// Labels for a set of run slugs that stay distinguishable. The shared prefix and the version
// suffix are dropped only where that leaves every label unique: two versions of one design
// (shop-v0-1, shop-v1-0) or two versioned subsystems (auth-v1, auth-v2) keep their versions.
export function labelsFor(slugs: string[], strip = ""): Map<string, string> {
  const short = new Map(slugs.map((slug) => [slug, displayName(slug, strip)]))
  const seen = new Set<string>()
  const repeats = new Set<string>()
  for (const label of short.values()) (seen.has(label) ? repeats : seen).add(label)
  // Where the short label repeats, the full name without the version stripped.
  const labelFor = (slug: string) => (repeats.has(short.get(slug) ?? "") ? displayName(slug, "", true) : (short.get(slug) ?? displayName(slug, strip)))
  return new Map(slugs.map((slug) => [slug, labelFor(slug)]))
}

// What the sidebar shows, gathered on its poll: the session's current run, the visible efforts
// (already sorted), how many are hidden, and the prefix every effort's root shares.
export type SidebarData = { cur: string | null; currentRoot: string | null; efforts: Effort[]; hidden: number; prefix: string }

export type Activity = { icon: string; label: string }

// Liveness of a run: is an agent actually working, stalled, waiting, or done?
export function activity(s: any, frame: string, now = Date.now(), stallMs = 10 * 60 * 1000): Activity {
  if (TERMINAL.has(s.phase)) return { icon: "■", label: s.phase }
  if (s.paused) return { icon: "⏸", label: "paused" }
  if (needsYou(s)) return { icon: "!", label: "needs you" }
  const d = s.dispatch
  if (d) {
    // The plugin persists a coarse heartbeat while the turn streams and the larger window
    // it is actually using while a tool runs, so an active turn is not shown as stalled.
    const window = inactivityWindow(s, stallMs)
    const lastSign = Date.parse(d.last_activity_at || "") || Date.parse(d.started_at || "") || Date.parse(s.updated_at || "") || 0
    if (lastSign && now - lastSign > window) return { icon: "⚠", label: `${d.role} stalled` }
    const retry = Number(d.retries) > 0 ? ` (retry ${d.retries})` : ""
    return { icon: frame, label: `${d.role}${retry} · r${d.round ?? s.round ?? "?"}` }
  }
  if (s.phase === "eliciting") return { icon: "·", label: "awaiting you" }
  if (s.phase === "awaiting_decomposition") return { icon: "·", label: "awaiting confirm" }
  return { icon: "·", label: "waiting" }
}

export function summary(run: Run, frame: string, now = Date.now(), stallMs = 10 * 60 * 1000) {
  if (run.damaged) return { head: "✗ damaged", detail: "state file unreadable · design files intact" }
  const s = run.state
  const a = activity(s, frame, now, stallMs)
  const findings: any[] = Array.isArray(s.open_findings) ? s.open_findings : []
  const open = findings.filter((f: any) => !isSettled(f))
  const gate = open.filter(isGating).length
  const history: any[] = Array.isArray(s.history) ? s.history : []
  const last = history[history.length - 1]
  const flags = `${s.paused ? " · paused" : ""}${needsYou(s) ? " · NEEDS YOU" : ""}${deliveryPending(s) ? " · delivery pending" : ""}`
  // A decompose root's integration rounds have their own budget.
  const base = Number(s.integration_base_round) > 0 ? Number(s.integration_base_round) : 0
  const budget = `${base ? "integration " : ""}${s.round == null ? "?" : s.round - base}/${s.budgets?.max_rounds ?? "?"}`
  return {
    head: `${a.icon} ${s.phase} · r${s.round ?? "?"} · ${s.design_revision ?? "?"}${flags}`,
    detail: `${a.label} · ${s.budgets?.mode ?? "?"} ${budget} · score ${last ? last.score : "-"} · open ${open.length} · gate ${gate}`,
  }
}

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

// The sidebar's text: a pure function of what it shows, so it is tested without a renderer.
// A panel with a focus area, a tree list and section rules:
//   rule / current design / rule / other designs / rule / command.
export function sidebarLines(d: SidebarData, frame: string, now = Date.now(), stallMs = 10 * 60 * 1000): string[] {
  const out: string[] = []
  const RULE = "─".repeat(32)
  // Designs in one worktree often share a prefix (d.prefix, over every effort); the sidebar shows
  // what distinguishes them, and keeps labels unique.
  const label = labelsFor(
    d.efforts.flatMap((effort) => effort.runs.map((run) => run.slug)),
    d.prefix,
  )
  const status = (run: Run) => {
    if (run.damaged) return "damaged"
    const a = activity(run.state, frame, now, stallMs)
    const phase = String(run.state.phase || "?")
    return a.label === phase ? phase : `${phase} · ${a.label}`
  }
  const compactStatus = (run: Run) => {
    const s = run.state
    if (run.damaged) return "damaged"
    if (needsYou(s)) return "needs you"
    if (deliveryPending(s)) return "delivery pending"
    if (s.paused) return "paused"
    const phase = String(s.phase || "?")
    if (ACCEPTED_TERMINAL.has(phase)) return "done"
    if (phase === "designing") return s.dispatch ? "working" : "waiting"
    if (phase === "responding" || phase === "falsifying" || phase === "verifying") return "review"
    if (phase === "eliciting") return "awaiting you"
    if (phase === "awaiting_decomposition") return "confirm"
    return phase.replaceAll("_", " ")
  }
  const metrics = (run: Run) => {
    const s = run.state
    if (run.damaged) return ["state file unreadable"]
    const base = Number(s.integration_base_round) > 0 ? Number(s.integration_base_round) : 0
    const round = `${base ? "int " : ""}${s.round == null ? "?" : s.round - base}/${s.budgets?.max_rounds ?? "?"}`
    const open = (Array.isArray(s.open_findings) ? s.open_findings : []).filter(
      (x: any) => !isSettled(x),
    ).length
    const gate = (Array.isArray(s.open_findings) ? s.open_findings : []).filter(
      (x: any) => isGating(x) && !isSettled(x),
    ).length
    return [
      `${s.budgets?.mode ?? "?"} · round ${round}`,
      open ? `${open} open` : "",
      gate ? `${gate} gate` : "",
    ].filter(Boolean).join(" · ")
  }
  out.push(RULE)
  d.efforts.forEach((effort, index) => {
    const last = index === d.efforts.length - 1
    const branch = last ? "└─ " : "├─ "
    const rail = last ? "   " : "│  "
    const current = d.cur ? effort.runs.find((r) => r.slug === d.cur) : undefined
    const need = effort.runs.some((r) => needsYou(r.state)) ? "! " : ""
    const marker = effort.root === d.currentRoot ? "▸ " : ""
    const who = current && current.slug !== effort.root ? ` › ${label.get(current.slug)}` : ""
    const subs = subsystemCounts(effort)
    const rollup = subs.total ? ` · ${subs.live}/${subs.total} live` : ""
    out.push(`${branch}${marker}${need}${label.get(effort.root)}${who}${rollup}`)
    if (current) {
      out.push(`${rail}${status(current)}`)
      out.push(`${rail}${metrics(current)}`)
    } else {
      const lead = effortLead(effort)
      const from = lead.slug !== effort.root ? `${label.get(lead.slug)} · ` : ""
      out.push(`${rail}${from}${status(lead)}`)
    }

    // A decomposed run is a tree: show every subsystem run and its state.
    const kids = effort.runs.filter((r) => r.slug !== effort.root)
    kids.forEach((child, childIndex) => {
      const lastChild = childIndex === kids.length - 1
      const childBranch = lastChild ? "└─ " : "├─ "
      const childNeed = needsYou(child.state) ? "! " : ""
      const childMarker = d.cur === child.slug ? "▸ " : ""
      out.push(`${rail}${childBranch}${childMarker}${childNeed}${label.get(child.slug)} · ${compactStatus(child)}`)
    })
    if (index < d.efforts.length - 1) out.push(RULE)
  })
  if (!d.efforts.length) out.push("  no active designs")
  out.push(RULE)
  const foot = d.hidden > 0 ? ` · ${d.hidden} hidden` : ""
  out.push(`/crucible${foot}`)
  return out
}
