// What the user and the Referee see: terminal reports, the session title, toasts, escalations and the prompts that carry them.

import * as fs from "node:fs/promises"
import * as path from "node:path"
import { adjudicationWhy, isFindingEscalation, nowIso, renderOpenIssues, summarize, withdrawStaleEscalations } from "../core.ts"
import { designDir, notificationsFile, relDesignDir } from "../paths.ts"
import { TERMINAL, allEscalations, isSettled, pendingEscalationsOf } from "../shared.ts"
import { api } from "./state"
import { readState, resolveSlug } from "./store"

// User-facing notices are appended here; the TUI plugin tails the file and shows them as
// toasts (V2 has no server-side toast API). Rotated at NOTIFICATIONS_MAX_BYTES: the TUI would
// otherwise re-read a file that grows for as long as the plugin is used.
const NOTIFICATIONS_MAX_BYTES = 1024 * 1024

// Wake the Referee session to put the proceed/cancel question to the user.
export async function promptReferee(dir: string, sessionId: string | null | undefined, text: string): Promise<boolean> {
  const client = api(dir)
  if (!client?.session?.prompt || !sessionId) return false
  try {
    await ensureRefereeAgent(client, sessionId)
    await client.session.prompt({
      sessionID: sessionId,
      text: `You are acting as the Crucible Referee. ${text}`,
    })
    return true
  } catch {
    return false
  }
}

export async function writeOpenIssues(dir: string, state: any) {
  state.residual = state.open_findings.filter((f: any) => !isSettled(f)).map((f: any) => f.id)
  for (const e of allEscalations(state)) if (e?.status !== "acknowledged") state.residual.push(`escalation:${e.requirement_id}`)
  try {
    await fs.writeFile(path.join(designDir(dir, state.slug), "08-open-issues.md"), renderOpenIssues(state))
  } catch {
    // the run directory is gone; the state still records the residual
  }
}

// Local effects of reaching a terminal phase (report, title, toast).
export async function finalizeTerminal(dir: string, state: any) {
  if (!TERMINAL.has(state.phase)) return
  // A terminal run must not carry an escalation for a finding that no longer exists.
  withdrawStaleEscalations(state)
  await writeOpenIssues(dir, state)
  await refreshTitle(dir, state)
  await notify(
    dir,
    `Crucible ${state.slug}: ${state.phase} (round ${state.round})${state.stop_reason ? ` — ${state.stop_reason}` : ""}`,
    state.phase === "converged" ? "success" : "warning",
  )
}

export async function refreshTitle(dir: string, state: any) {
  const client = api(dir)
  if (!client || !state?.session_id) return
  try {
    // The user's own title for their session is left alone: only an untitled session, or one the
    // plugin already named, is (re)named as the run progresses.
    const current = String((await client.session.get?.({ sessionID: state.session_id }))?.title ?? "")
    if (current && !current.startsWith("Crucible:")) return
    const last = state.history?.[state.history.length - 1]
    const badge = last ? ` score=${last.score}` : ""
    await client.session.update({
      sessionID: state.session_id,
      title: `Crucible: ${state.system} [r${state.round} ${state.phase}${badge}]`,
    })
  } catch {
  }
}

// User-facing notice; the TUI plugin tails the file and shows a toast.
export async function notify(dir: string, message: string, variant: string): Promise<boolean> {
  try {
    const file = notificationsFile()
    const line = JSON.stringify({ at: nowIso(), dir, message, variant }) + "\n"
    const size = await fs.stat(file).then((st) => st.size, () => 0)
    if (size > 0 && size + line.length > NOTIFICATIONS_MAX_BYTES) await fs.rename(file, `${file}.1`).catch(() => {})
    await fs.appendFile(file, line)
    return true
  } catch {
    return false
  }
}

// What every tool response carries as `status`: the compact summary. design_status returns the full one.
export const statusOf = (state: any) => summarize(state, { compact: true })

function roundSummary(state: any) {
  const h = state.history[state.history.length - 1]
  if (!h) return `r${state.round} ${state.phase}`
  return `r${h.round}: ${h.blockers} blocker, ${h.majors} major, ${h.minors} minor · gate ${h.gate} · score ${h.score}`
}

export async function toastProgress(dir: string, state: any) {
  if (TERMINAL.has(state.phase)) return
  await notify(dir, `Crucible ${state.slug} · ${roundSummary(state)} · next ${state.phase}`, "info")
}

// Pending escalations, whether stored as the `escalations` set or the mirror.
export const pendingEscalations = pendingEscalationsOf

// The session that speaks for the user: a subsystem borrows its root's.
export async function refereeSessionId(dir: string, state: any): Promise<string | null> {
  if (state?.session_id) return state.session_id
  if (state?.parent_slug) {
    const root = await readState(dir, state.parent_slug)
    return root?.session_id || null
  }
  return null
}

// Surface pending escalations: a toast plus a forced Referee turn that opens a question dialog.
export async function notifyEscalations(dir: string, state: any) {
  const pending = pendingEscalations(state)
  if (!pending.length) return
  const fresh = pending.filter((e: any) => e.notified !== true)
  if (!fresh.length) return
  const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ""
  const sessionId = await refereeSessionId(dir, state)
  if (!sessionId) {
    for (const e of fresh) e.delivery_error = "no referee session"
    await notify(dir, `Crucible ${state.slug}: ${fresh.length} decision(s) pending, but no Referee session is available`, "warning")
    return
  }
  const lines = fresh
    .map((e: any) => {
      const f = isFindingEscalation(e) ? (state.open_findings || []).find((x: any) => x.id === e.requirement_id) : null
      const detail = f ? `${f.severity} ${f.category}${f.status === "needs_adjudication" ? ` (${adjudicationWhy(f)})` : ""}: ${String(f.claim).slice(0, 140)}` : e.reason
      return `- [${state.slug}] ${e.requirement_id} (${f ? "finding" : "notice"}): ${detail}`
    })
    .join("\n")
  const delivered = await promptReferee(
    dir,
    sessionId,
    `Crucible run '${state.slug}' has ${fresh.length} new item(s) needing the user's decision:\n${lines}\n\n` +
      `Call the question tool NOW — do not only describe it in text. Ask one question per item. For a finding, offer ` +
      `"Ratify as resolved", "Accept the risk", "Reopen", "Leave for now", and for each item the user decides call ` +
      `design_decide with { finding_id, decision: "resolved" | "accepted_risk" | "reopen" }. For a notice (not a finding), ` +
      `offer "Acknowledge" / "Leave for now"; acknowledging calls design_decide with { finding_id: <the id>, decision: ` +
      `"accepted_risk" } and silences it until its situation changes (it does not bypass the gate). Add slug ` +
      `"${state.slug}" if an id is ambiguous. If a ruling changes what a requirement says, amend it with design_amend_requirement. Do not revise the design yourself. ` +
      // A session without a person at the console cannot ask: the host then tells the model to "make
      // reasonable assumptions", which for a Referee would be an invented ruling. Seen live.
      `If the question tool reports that this session is non-interactive, do not stop and do not assume a ruling: ` +
      `leave every item pending, say in your reply which items wait for the user, and continue whatever you were doing that does not depend on them.`,
  )
  if (!delivered) {
    for (const e of fresh) e.delivery_error = "referee prompt failed"
    await notify(dir, `Crucible ${state.slug}: ${fresh.length} decision(s) pending; the Referee question could not be delivered`, "warning")
    return
  }
  for (const e of fresh) {
    e.notified = true
    e.notified_at = nowIso()
    delete e.delivery_error
  }
  // "Needs you" is only advertised after the Referee prompt that carries the question
  // was accepted by the host. A failed delivery stays visible as delivery pending.
  await notify(dir, `Crucible ${state.slug} needs you: ${fresh[0].reason}${more}`, "warning")
}

// Wake the Referee session to put the proceed/cancel question to the user.
export async function ensureRefereeAgent(client: any, sessionID: string) {
  try {
    // Only built-in primaries (build) are trusted to carry the question tool.
    const session = await client.session.get({ sessionID })
    if (session?.agent && session.agent !== "build") await client.session.switchAgent({ sessionID, agent: "build" })
  } catch {
  }
}

// The `compaction` hook: the run's essentials, so a compacted session keeps the run active.
export async function compactionContext(dir: string, event: any): Promise<void> {
  const sid = event?.sessionID
  if (!sid || !Array.isArray(event.system)) return
  const slug = await resolveSlug(dir, undefined, sid)
  if (!slug) return
  const state = await readState(dir, slug)
  if (!state) return
  const role = Object.entries(state.sessions || {}).find(([, id]) => id === sid)?.[0]
  const open = state.open_findings.filter((f: any) => !isSettled(f)).map((f: any) => f.id)
  event.system.push({
    type: "text",
    text: `Crucible run '${slug}' (${state.system})${role ? `, you are its ${role}` : ""}: phase=${state.phase}, round=${state.round}, revision=${state.design_revision}, design_dir=${relDesignDir(dir, slug)}, coverage_gaps=[${state.coverage.gaps.join(", ")}], open_findings=[${open.join(", ")}]. Keep this run active; do not re-elicit requirements after compaction. The protocol's schemas and rules may not survive this compaction: call design_protocol again before your next design_* call if they are no longer in your context, rather than working from memory or from the plugin's source.`,
  })
}
