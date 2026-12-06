// The loop: dispatch, the watchdog, child sessions, recovery, and the cross-run effects of a change.

import * as fs from "node:fs/promises"
import * as path from "node:path"
import { readdirSync } from "node:fs"
import { beginRound, childSlug, childrenGate, effectiveRequired, flaggedLastTurn, nowIso, requirementsAddedSince, withdrawStaleEscalations } from "../core.ts"
import { applyRootGuards, buildChildren, refreshParent, waitingOn } from "./decomposition"
import { execFileAsync } from "./evidence"
import { runScratch, sessionPermissions } from "./guards"
import { relDesignDir } from "../paths.ts"
import { finalizeTerminal, notify, notifyEscalations, pendingEscalations, promptReferee, refereeSessionId, refreshTitle } from "./reporting"
import { TERMINAL, isAcceptedTerminal } from "../shared.ts"
import { BUSY_GRACE_MS, TOOL_WATCHDOG_MS, advancing, api, effectiveShellPolicy, effectiveWatchdogMs, forgetShellCall, heartbeatMs, lastCompacted, lockKey, shellRuns, watchdogSweepMs, watchdogs, withLock } from "./state"
import { bindSession, lockForRun, pruneRegistry, readCommands, readState, registryRuns, resolveSlug, saveState } from "./store"

let watchdogSweeper: ReturnType<typeof setInterval> | null = null

// Cross-run effects of a subsystem change: refresh its root and release dependents.
export async function afterRunChange(dir: string, state: any) {
  if (!state?.parent_slug) return
  await refreshParent(dir, state)
  await pumpChildren(dir, state.parent_slug)
}

// Stop a run as no_progress: persist first, then let its root react.
async function failRun(dir: string, state: any, reason: string) {
  // The run was interrupted mid-phase (a stalled, failed or deleted session): resuming it returns
  // to that phase, so an answer the Architect still owes is asked for again rather than skipped.
  state.stopped_from = state.phase
  state.dispatch = null
  state.phase = "no_progress"
  state.stop_reason = reason
  await finalizeTerminal(dir, state)
  await saveState(dir, state)
  await afterRunChange(dir, state)
}

function dispatchPrompt(state: any, role: string, first: boolean, opts: { designDir: string; retry?: boolean; stalled?: boolean; masked?: any[] }) {
  const terminalTool = role === "architect" ? "design_respond" : "design_submit_verdict"
  const base = `Crucible ${first ? "dispatch" : "continuation"}. Run slug: ${state.slug}. Round: ${state.round}. Role: ${role}. Current revision: ${state.design_revision}. Working directory: ${opts.designDir}. Scratch directory for this run: ${runScratch(state.slug)} (also $CRUCIBLE_SCRATCH); keep evidence scripts and data there.`
  const sub = state.parent_slug
    ? ` You are subsystem '${state.namespace || state.slug}' of root run '${state.parent_slug}'; your requirement ids are namespaced and traceable to the root ledger.`
    : ""
  let blocked = ""
  if (state.acceptance_blocked_by_parent) {
    const found: any[] = state.parent_block_findings || []
    const list = found.length
      ? found.map((f: any) => `${f.id} (${f.severity}${f.category ? ` ${f.category}` : ""}): ${String(f.claim || "").slice(0, 240)}`).join("; ")
      : state.acceptance_blocked_by_parent
    blocked =
      role === "architect"
        ? ` The parent run '${state.parent_slug}' rejected this subsystem in its integration review: ${list}. Rework the design to address it specifically; your acceptance waits until you complete a round after the rejection, and the parent re-verifies the rework.`
        : ` The parent run '${state.parent_slug}' rejected this subsystem in its integration review: ${list}. Verify whether the current revision addresses it, and raise it as a finding (citing the affected requirement) if it does not.`
  }
  const intro = first
    ? "Before acting, call design_protocol to load the protocol. "
    : "This continues your existing session for this run; your prior work is in context, so do not re-read the protocol or the full artifacts unless needed (if the protocol is no longer in your context, call design_protocol again). "
  const tail =
    role === "architect"
      ? `${intro}Call design_get_context({slug:"${state.slug}", role:"architect"}), then revise the design artifacts in ${opts.designDir} and call design_respond with response_json exactly as your system prompt specifies. Call the tool before ending your turn.`
      : `${intro}Call design_get_context({slug:"${state.slug}", role:"falsifier"}), then adversarially review the design in ${opts.designDir} and call design_submit_verdict with verdict_json exactly as your system prompt specifies. Call the tool before ending your turn.`
  const budget = state.budgets?.max_spec_lines
  const over = budget && (state.spec_lines || 0) > budget
  const simplify = over
    ? ` SPEC OVER BUDGET (${state.spec_lines}/${budget} lines): prefer removing or reusing mechanism over adding; use disposition "simplify" wherever possible and do not add new sections.`
    : ""
  const nudge = opts.stalled
    ? ` Your previous turn in this session ended without calling ${terminalTool}; finish the work and call ${terminalTool} before ending your turn (if it returned an error, fix what it reported and call it again).`
    : opts.retry
      ? ` Your previous attempt was interrupted; continue from where you left off and call ${terminalTool} before ending your turn.`
      : ""
  // What the agent's previous turn ran with a misleading exit status, said once, at its next turn.
  const masked = opts.masked?.length
    ? ` LAST TURN, ${opts.masked.length} of the commands you ran had an exit status that is not the check's own (a trailing echo or true, a check piped into another command) or reported a failure: ${opts.masked
        .slice(0, 3)
        .map((t) => String(t.command).split(/\s+/).slice(0, 6).join(" "))
        .join("; ")}. Do not rely on their recorded exit status: rerun such a check on its own, and record it with design_record_evidence if it backs a claim.`
    : ""
  const fixes = (state.verify?.ids || []).map((id: string) => {
    const f = (state.open_findings || []).find((x: any) => x.id === id)
    return f ? `${id} (${String(f.claim || "").slice(0, 100)})` : id
  })
  // Requirements that joined the ledger after the previous round began: for the Falsifier, ones no
  // review has held the design to; for the Architect, ones its last revision may predate. The
  // hand-off lists the whole ledger, where a new row among many is easy to miss.
  const added = requirementsAddedSince(state, state.round - 1)
  const them = added.length === 1 ? "it" : "them"
  const pending = [
    fixes.length
      ? `the Architect's round-${state.verify.round} fixes have not been checked: ${fixes.join("; ")}. Check each first and re-raise any that does not hold by its same id, citing evidence recorded this round`
      : "",
    added.length
      ? `no review has yet held the design to ${added.join(", ")}, added to the ledger ${state.round <= 1 ? "after it was confirmed" : `after round ${state.round - 1}'s review began`}. Check the design against ${them} and raise a finding that cites ${them} wherever it falls short`
      : "",
  ].filter(Boolean)
  const verify =
    role !== "falsifier"
      ? added.length
        ? ` NEW IN THE LEDGER: ${added.join(", ")} (see the hand-off's requirements). This revision must meet ${them}, whether or not a finding cites ${them}.`
        : ""
      : state.verify && pending.length
        ? ` VERIFICATION PASS: the run is ready to ${state.verify.target === "awaiting_decomposition" ? "split into subsystems" : "be accepted"}, but ${pending.join(". Also, ")}. Report anything else as usual.`
        : added.length
          ? ` NEW IN THE LEDGER: ${pending.join("")}.`
          : ""
  const integ =
    state.decompose && (state.subsystems || []).length && role === "falsifier"
      ? " The hand-off's subsystem_loose_ends lists the subsystems' unresolved and accepted findings; check each for a cross-subsystem gap the root must close (raise it with subsystem_ref if a subsystem must change)."
      : ""
  return `${base}${sub}${blocked}\n${tail}${verify}${integ}${simplify}${nudge}${masked}`
}

function armWatchdog(dir: string, slug: string, childID: string, timeout: number) {
  const now = Date.now()
  watchdogs.set(childID, { last: now, persisted: now, dir, slug, timeout, tools: new Set(), pending: new Set<string>(), started: false })
  startWatchdogSweeper()
}

// The window the sweeper would use right now: a running tool gets the longer one.
function activeWindow(w: { timeout: number; tools: Set<string> }) {
  return w.tools.size ? Math.max(w.timeout, TOOL_WATCHDOG_MS) : w.timeout
}

// Mark a dispatched child alive; cheap, since it runs on every streamed token. The first
// activity also marks the turn started even when the busy status event was missed.
export function touchWatchdog(childID: string) {
  const w = watchdogs.get(childID)
  if (!w) return
  const now = Date.now()
  w.last = now
  if (!w.started) {
    w.started = true
    w.persisted = now
    void persistHeartbeat(w.dir, w.slug, childID, activeWindow(w))
    return
  }
  if (now - w.persisted >= heartbeatMs()) {
    w.persisted = now
    void persistHeartbeat(w.dir, w.slug, childID, activeWindow(w))
  }
}

async function persistHeartbeat(dir: string, slug: string, childID: string, fallbackWindow: number) {
  try {
    await withLock(await lockForRun(dir, slug), async () => {
      const state = await readState(dir, slug)
      if (!state?.dispatch || state.dispatch.child_session_id !== childID) return
      const w = watchdogs.get(childID)
      state.dispatch.started = true
      state.dispatch.last_activity_at = nowIso()
      // Read the live tool set at write time so an in-flight heartbeat cannot persist a
      // stale window that a tool start/stop already replaced.
      state.dispatch.watchdog_ms = w ? activeWindow(w) : fallbackWindow
      await saveState(dir, state)
    })
  } catch {
  }
}

// Running tool calls per dispatched child, from the V2 tool lifecycle events. A tool
// start/stop also persists the window the TUI should use, so its badge tracks the sweeper.
export function noteTool(childID: string, event: any) {
  const w = watchdogs.get(childID)
  const id = event?.data?.id
  if (!w || !id) return
  const before = w.tools.size > 0
  if (event.type === "session.tool.input.started" || event.type === "session.tool.called") w.tools.add(String(id))
  else if (event.type === "session.tool.success" || event.type === "session.tool.failed") w.tools.delete(String(id))
  const after = w.tools.size > 0
  if (before !== after) {
    w.started = true
    w.persisted = Date.now()
    void persistHeartbeat(w.dir, w.slug, childID, activeWindow(w))
  }
}

function clearWatchdog(childID: string) {
  watchdogs.delete(childID)
  if (watchdogs.size === 0) stopWatchdogSweeper()
}

let watchdogSweepPeriod = 0

// One sweeper serves every loaded worktree, at the strictest period any of them asked for. A timer
// already running at a longer period is replaced: an instance that asks for a faster sweep must get
// it, not inherit the pace of whichever instance happened to start the timer first.
function startWatchdogSweeper() {
  const period = watchdogSweepMs()
  if (watchdogSweeper && period >= watchdogSweepPeriod) return
  if (watchdogSweeper) clearInterval(watchdogSweeper)
  watchdogSweepPeriod = period
  watchdogSweeper = setInterval(() => {
    void sweepWatchdogs()
  }, period)
  // Do not keep the host process alive solely for the sweeper.
  ;(watchdogSweeper as any)?.unref?.()
}

export function stopWatchdogSweeper() {
  if (!watchdogSweeper) return
  clearInterval(watchdogSweeper)
  watchdogSweeper = null
  watchdogSweepPeriod = 0
}

// Fire only for a child silent past its window.
async function sweepWatchdogs() {
  const now = Date.now()
  for (const [childID, w] of [...watchdogs]) {
    // Waiting on the user's permission is not inactivity; a running tool gets the longer window.
    if (w.pending.size || now - w.last < (w.tools.size ? Math.max(w.timeout, TOOL_WATCHDOG_MS) : w.timeout)) continue
    watchdogs.delete(childID)
    try {
      void withLock(await lockForRun(w.dir, w.slug), async () => {
        const state = await readState(w.dir, w.slug)
        if (!state || !state.dispatch || state.dispatch.child_session_id !== childID) return
        await retryOrFail(w.dir, state, state.dispatch, "watchdog_timeout")
      }).catch(() => {})
    } catch {
    }
  }
  if (watchdogs.size === 0) stopWatchdogSweeper()
}

// This user's processes whose environment carries the marker (Linux /proc, macOS ps; elsewhere none).
async function markedPids(marker: string): Promise<number[]> {
  const pids: number[] = []
  try {
    if (process.platform === "linux") {
      const names = readdirSync("/proc").filter((n) => /^\d+$/.test(n) && +n !== process.pid)
      const environs = await Promise.allSettled(names.map((n) => fs.readFile(`/proc/${n}/environ`, "utf8")))
      environs.forEach((environ, i) => {
        if (environ.status === "fulfilled" && environ.value.split("\0").includes(marker)) pids.push(+names[i])
      })
    } else if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-E", "-ww", "-ax", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 })
      for (const line of stdout.split("\n")) {
        const pid = parseInt(line.trim(), 10)
        if (pid && pid !== process.pid && line.split(/\s+/).includes(marker)) pids.push(pid)
      }
    }
  } catch {
  }
  return pids
}

// Containers are started by the daemon and never carry the env marker; remove them by the label the bash hook injects.
async function removeLabelledContainers(key: string, value: string) {
  for (const bin of ["docker", "podman"]) {
    try {
      const { stdout } = await execFileAsync(bin, ["ps", "-aq", "--filter", `label=${key}=${value}`], { timeout: 10000, encoding: "utf8" })
      const ids = stdout.split(/\s+/).filter(Boolean)
      if (ids.length) await execFileAsync(bin, ["rm", "-f", ...ids], { timeout: 10000 })
    } catch {
      // the binary is absent or its daemon is down: nothing to remove
    }
  }
}

// Terminate an agent's leftover processes; survivors are re-found (never a reused pid) and killed after 2s.
// Kill this user's processes whose environment has the marker (catches detached daemons): SIGTERM, then SIGKILL.
export async function killMarked(marker: string) {
  const m = marker.match(/^CRUCIBLE_(SESSION|WORKTREE)=(.*)$/s)
  if (m) await removeLabelledContainers(`crucible.${m[1].toLowerCase()}`, m[2])
  const send = (pids: number[], sig: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        process.kill(pid, sig)
      } catch {
      }
    }
  }
  const pids = await markedPids(marker)
  if (!pids.length) return
  send(pids, "SIGTERM")
  setTimeout(
    () =>
      markedPids(marker)
        .then((left) => send(left, "SIGKILL"))
        .catch(() => {}),
    2000,
  ).unref?.()
}

// Leftover-process cleanup runs in the background: a slow container daemon must not hold up a turn.
const reap = (marker: string) => void killMarked(marker).catch(() => {})

async function abortSession(dir: string, id: string) {
  clearWatchdog(id)
  forgetShellCall(id)
  reap(`CRUCIBLE_SESSION=${id}`)
  try {
    await api(dir)?.session?.interrupt?.({ sessionID: id })
  } catch {
  }
}

// Abort dispatched child sessions when the run is stopped or paused.
export async function abortSessions(dir: string, state: any, onlyCurrent = false) {
  const ids: string[] = onlyCurrent ? [state.dispatch?.child_session_id].filter(Boolean) : state.managed_sessions || []
  for (const id of ids) await abortSession(dir, id)
  // Stopping a root stops the whole effort: abort its subsystems' sessions too.
  if (!onlyCurrent && state.decompose) {
    for (const sub of state.subsystems || []) {
      const child = await readState(dir, childSlug(state, sub))
      if (!child) continue
      for (const id of child.managed_sessions || []) await abortSession(dir, id)
    }
  }
}

// A child of a terminal root is over with it, whatever reports in afterwards: recovery, an idle, a
// failure or the watchdog must not re-drive its turn (a sibling still in flight when another
// required child failed the root used to be re-dispatched by its own idle).
async function stoppedByParent(dir: string, state: any): Promise<boolean> {
  if (!state.parent_slug) return false
  const root = await readState(dir, state.parent_slug)
  if (!root || !TERMINAL.has(root.phase)) return false
  state.dispatch = null
  if (!TERMINAL.has(state.phase)) {
    state.stopped_from = state.phase
    state.phase = "stopped"
    state.stop_reason = "parent_terminal"
  }
  await saveState(dir, state)
  return true
}

// Forget a role's child session, so the role's next dispatch makes a fresh one.
async function forgetSession(dir: string, state: any, role: string) {
  const childID = state.sessions?.[role]
  if (state.sessions) delete state.sessions[role]
  state.managed_sessions = (state.managed_sessions || []).filter((id: string) => id !== childID)
  if (state.session_policy) delete state.session_policy[role]
  await saveState(dir, state)
}

// A role's child session that has never completed a turn, and has now twice ended one without its
// tool call, is replaced by a fresh one, once. What is wrong with such a session is wrong with the
// session: on another machine a child created from inside a convergence handler had none of the
// plugin's tools, and every turn in it failed alike for seven hours, though its sibling sessions
// were fine. A session that has completed a turn is never replaced (its context is the role's
// memory), and two fresh sessions failing the same way is the run's answer, not the session's.
// The inactivity window keeps its own contract: one retry, then no_progress.
async function restartInFreshSession(dir: string, state: any, role: string, why: string): Promise<boolean> {
  if (state.session_ok?.[role] === true || state.fresh_session?.[role]) return false
  state.fresh_session = { ...(state.fresh_session || {}), [role]: why }
  state.stall_count = 0
  await forgetSession(dir, state, role)
  await notify(dir, `Crucible ${state.slug}: the ${role}'s session never completed a turn (${why}); continuing in a fresh session.`, "warning")
  return true
}

// One retry per role, then give up with a terminal reason.
async function retryOrFail(dir: string, state: any, dispatch: any, reason: string) {
  if (await stoppedByParent(dir, state)) return
  // A paused or terminal run must never be re-dispatched or downgraded.
  if (TERMINAL.has(state.phase) || state.paused) {
    state.dispatch = null
    await saveState(dir, state)
    return
  }
  if ((dispatch?.retries || 0) < 1) {
    const childID = dispatch?.child_session_id
    state.dispatch = null
    await saveState(dir, state)
    // Stop the hung turn before re-prompting the same session.
    if (childID) await abortSession(dir, childID)
    const retries = (dispatch.retries || 0) + 1
    try {
      await dispatchRole(dir, state, dispatch.role, retries)
    } catch {
      // dispatchRole dropped a dead session; one more attempt gets a fresh one.
      try {
        await dispatchRole(dir, state, dispatch.role, retries)
      } catch (error: any) {
        await failRun(dir, state, `${reason}; retry failed: ${error?.message || String(error)}`)
      }
    }
    return
  }
  await failRun(dir, state, reason)
}

export function parseModelRef(ref: any) {
  const v = String(ref ?? "").trim()
  const i = v.indexOf("/")
  if (i <= 0 || i === v.length - 1 || /\s/.test(v)) return null
  return { providerID: v.slice(0, i), modelID: v.slice(i + 1) }
}

// "inherit" (or empty/default) clears a per-role model override.
export function isInheritModel(ref: any) {
  return /^(|inherit|default|none)$/i.test(String(ref ?? "").trim())
}

// Give every agent session of the run the current policy's rules. Called when the policy changes:
// a reused session otherwise gets them at its next dispatch, and a turn already in flight went on
// asking under the old rules while the plugin, reading the run, refused every ask (seen live: a run
// switched from `ask` to `guarded` mid-turn, and the Falsifier lost its shell for the whole turn).
export async function syncSessionPolicies(dir: string, state: any) {
  const policy = effectiveShellPolicy(state, dir)
  const client = api(dir)
  for (const [role, sid] of Object.entries(state.sessions || {})) {
    if (!sid || !(state.managed_sessions || []).includes(sid) || state.session_policy?.[role] === policy) continue
    try {
      await client.session.update({ sessionID: sid, permissions: sessionPermissions(policy) })
      state.session_policy = { ...(state.session_policy || {}), [role]: policy }
    } catch {
      // the session is gone: the next dispatch makes a new one under the current policy
    }
  }
}

async function dispatchRole(dir: string, state: any, role: string, retries = 0) {
  const client = api(dir)
  const model = parseModelRef(state.models?.[role])
  const modelRef = model ? { providerID: model.providerID, id: model.modelID } : undefined
  // One long-lived child session per role per run, kept separate to preserve independence.
  state.sessions = state.sessions || {}
  let childID: string | undefined = state.sessions[role]
  const first = !childID
  if (!childID) {
    const parentID = await refereeSessionId(dir, state)
    const created = await client.session.create({
      ...(parentID ? { parentID } : {}),
      title: `crucible:${state.slug}:${role}`,
      agent: role,
      ...(modelRef ? { model: modelRef } : {}),
      permissions: sessionPermissions(effectiveShellPolicy(state, dir)),
    })
    childID = created?.id
    if (!childID) throw new Error("Failed to create child session for dispatch.")
    // It must live where the run lives. The host loads plugins per directory, so a child created
    // elsewhere has none of this plugin's tools, and every turn in it fails the same way.
    let elsewhere: string | null = null
    try {
      const info = await client.session.get({ sessionID: childID })
      if (typeof info?.directory === "string" && info.directory) {
        const here = await fs.realpath(dir).catch(() => path.resolve(dir))
        const there = path.resolve(info.directory)
        if (there !== here && there !== path.resolve(dir)) elsewhere = info.directory
      }
    } catch {
      // a host that cannot say where the session lives is not second-guessed
    }
    if (elsewhere) {
      try {
        await client.session.delete({ sessionID: childID })
      } catch {
        // left behind, but forgotten: nothing will prompt it
      }
      throw new Error(`The child session was created in ${elsewhere}, not in ${dir}.`)
    }
    state.sessions[role] = childID
    await bindSession(dir, childID, state.slug)
    state.managed_sessions = state.managed_sessions || []
    if (!state.managed_sessions.includes(childID)) state.managed_sessions.push(childID)
    state.session_policy = { ...(state.session_policy || {}), [role]: effectiveShellPolicy(state, dir) }
  }
  // A reused session gets the current policy's rules (later rules win in opencode).
  const policy = effectiveShellPolicy(state, dir)
  if (state.session_policy?.[role] !== policy) {
    try {
      await client.session.update({ sessionID: childID, permissions: sessionPermissions(policy) })
      state.session_policy = { ...(state.session_policy || {}), [role]: policy }
    } catch {
    }
  }
  // A reused session gets the run's current model override (a no-op when unchanged).
  if (modelRef) {
    try {
      await client.session.switchModel({ sessionID: childID, model: modelRef })
    } catch {
    }
  }
  await fs.mkdir(runScratch(state.slug), { recursive: true }).catch(() => {})
  const stalled = (state.stall_count || 0) > 0
  state.dispatch = {
    attempt_id: `${state.slug}-${Date.now()}`,
    role,
    agent: role,
    child_session_id: childID,
    round: state.round,
    phase: state.phase,
    revision: state.design_revision,
    retries,
    started: false,
    started_at: nowIso(),
    // The base inactivity window; tool start/stop updates it for the TUI badge.
    watchdog_ms: effectiveWatchdogMs(state, dir),
  }
  await saveState(dir, state)
  armWatchdog(dir, state.slug, childID as string, effectiveWatchdogMs(state, dir))
  await refreshTitle(dir, state)
  try {
    await client.session.prompt({
      sessionID: childID,
      text: dispatchPrompt(state, role, first, {
        designDir: relDesignDir(dir, state.slug),
        retry: retries > 0,
        stalled,
        masked: flaggedLastTurn(await readCommands(dir, state.slug), childID),
      }),
    })
  } catch (error) {
    // The reused session may be gone; drop it so the retry recreates it.
    delete state.sessions[role]
    state.managed_sessions = (state.managed_sessions || []).filter((id: string) => id !== childID)
    await saveState(dir, state)
    if (childID) await abortSession(dir, childID)
    throw error
  }
  state.dispatch_error_count = 0
  await saveState(dir, state)
}

export async function advance(dir: string, slug: string, allowRetry = true) {
  const key = lockKey(dir, slug)
  if (advancing.has(key)) return
  advancing.add(key)
  try {
    const state = await readState(dir, slug)
    if (!state) return
    if (await stoppedByParent(dir, state)) return
    if (TERMINAL.has(state.phase) || state.paused) return
    if (state.dispatch) return
    if (state.phase === "eliciting" || state.phase === "awaiting_confirmation" || state.phase === "awaiting_decomposition") return
    if (state.decompose) {
      // Gate on the subsystems as they are on disk, not a possibly stale summary.
      if ((state.subsystems || []).length) {
        state.children = await buildChildren(dir, state)
        state.waiting_on = waitingOn(state)
      }
      const gate = childrenGate(state)
      if (gate === "failed") {
        state.phase = "blocked"
        state.stop_reason = "required subsystem failed or rejected"
        await finalizeTerminal(dir, state)
        await saveState(dir, state)
        return
      }
      if (gate === "waiting") return
    }

    let role: string
    if (state.phase === "designing") {
      if (state.design_revision === "v0") {
        role = "architect"
      } else {
        beginRound(state)
        role = "falsifier"
      }
    } else if (state.phase === "falsifying") {
      role = "falsifier"
    } else if (state.phase === "responding") {
      role = "architect"
    } else {
      return
    }
    await saveState(dir, state)
    await dispatchRole(dir, state, role)
  } catch (e: any) {
    const state = await readState(dir, slug)
    if (!state) return
    // Do not turn a run the user paused or that already finished into a failure.
    if (TERMINAL.has(state.phase) || state.paused) {
      state.dispatch = null
      await saveState(dir, state)
      return
    }
    state.dispatch = null
    const count = (state.dispatch_error_count || 0) + 1
    state.dispatch_error_count = count
    await saveState(dir, state)
    if (allowRetry && count <= 1) {
      advancing.delete(key)
      await advance(dir, slug, false)
      return
    }
    await failRun(dir, state, `dispatch_error: ${e?.message || String(e)}`)
  } finally {
    advancing.delete(key)
  }
}

// Start a root's subsystem runs in dependency order, up to the parallelism cap.
export async function pumpChildren(dir: string, rootSlug: string) {
  const root = await readState(dir, rootSlug)
  if (!root || !root.decompose) return
  // A terminal or paused root must never (re)start subsystems.
  if (TERMINAL.has(root.phase) || root.paused) return
  root.children = await buildChildren(dir, root)
  root.waiting_on = waitingOn(root)
  await applyRootGuards(dir, root)
  await saveState(dir, root)
  // A failed children gate blocks the root immediately.
  const gate = childrenGate(root)
  if (gate === "failed") {
    await advance(dir, rootSlug)
    return
  }
  const cap = Number(root.max_parallel) > 0 ? Number(root.max_parallel) : 1
  const required = effectiveRequired(root)
  const acceptedName = (name: string) => {
    const c = root.children.find((x: any) => x.name === name)
    return !!c && isAcceptedTerminal(c.phase)
  }
  const states = new Map<string, any>()
  for (const c of root.children) states.set(c.slug, await readState(dir, c.slug))
  const inProgress = (st: any) =>
    !!st && !TERMINAL.has(st.phase) && !st.paused && (!!st.dispatch || st.round > 0 || st.design_revision !== "v0")
  let active = 0
  for (const c of root.children) {
    const st = states.get(c.slug)
    if (!inProgress(st)) continue
    active += 1
    if (!st.dispatch) await advance(dir, c.slug)
  }
  const candidates = [...root.children]
    .sort((a: any, b: any) => Number(required.has(b.name)) - Number(required.has(a.name)))
    .filter((c: any) => {
      const st = states.get(c.slug)
      return !!st && !inProgress(st) && !TERMINAL.has(st.phase) && !st.paused && !st.dispatch && (c.depends_on || []).every(acceptedName)
    })
  for (const c of candidates.slice(0, Math.max(0, cap - active))) await advance(dir, c.slug)
  // Re-arm the root once its children are all accepted (integration round).
  if (gate === "ready") await advance(dir, rootSlug)
}

// A dispatched turn begins with a busy status; record it so a later idle is trusted.
export async function onBusy(dir: string, childID: string) {
  const slug = await resolveSlug(dir, undefined, childID)
  if (!slug) return
  await withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    if (!state || !state.dispatch || state.dispatch.child_session_id !== childID) return
    if (state.dispatch.started !== true) {
      state.dispatch.started = true
      await saveState(dir, state)
    }
  })
}

export async function onIdle(dir: string, childID: string, created?: number) {
  const slug = await resolveSlug(dir, undefined, childID)
  if (!slug) return
  await withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    if (!state) return
    const d = state.dispatch
    // The idle of a turn the plugin already replaced, or one already handled, is not this turn's end.
    if (!d || d.child_session_id !== childID || predates(d, created) || alreadyHandled(state, "end", created)) return
    noteHandled(state, "end", created)
    const advanced = state.phase !== d.phase || state.design_revision !== d.revision
    // The in-memory flag covers the window before the first heartbeat write lands.
    const started = d.started === true || watchdogs.get(childID)?.started === true
    const age = Date.now() - (Date.parse(d.started_at || "") || 0)
    // Ignore an idle that arrives before the turn began (spurious or compaction).
    if (!advanced && !started && age < BUSY_GRACE_MS) return
    // A compaction idle arrives mid-turn; do not treat it as the turn finishing.
    if (!advanced && Date.now() - (lastCompacted.get(childID) || 0) < BUSY_GRACE_MS) return
    lastCompacted.delete(childID)
    clearWatchdog(childID)
    // The turn is over: its captured shell output has served its purpose (evidence is recorded during the turn).
    forgetShellCall(childID)
    reap(`CRUCIBLE_SESSION=${childID}`)
    state.dispatch = null
    state.dispatch_error_count = 0
    // A turn that advanced the run proves its session: whatever such a session has, it works.
    if (advanced) {
      state.stall_count = 0
      state.session_ok = { ...(state.session_ok || {}), [d.role]: true }
    } else state.stall_count = (state.stall_count || 0) + 1
    await saveState(dir, state)

    if (TERMINAL.has(state.phase) || state.paused) return
    if (!advanced && state.stall_count >= 2) {
      if (await restartInFreshSession(dir, state, d.role, "two of its turns ended without the role's tool call")) {
        await advance(dir, slug)
        return
      }
      await failRun(dir, state, "dispatch_stalled")
      return
    }
    await advance(dir, slug)
  })
}

// The same child session serves every turn of a role, so a report is matched to a dispatch by
// session alone unless its age is read too. The host stamps every event with its creation time and
// the plugin stamps a dispatch when it is made: a report older than the dispatch in flight is the
// earlier turn's, whether it is a duplicate or one that waited on the lock while the retry began.
// Without this, one delivered failure ended the retry that the first one had just started.
function predates(dispatch: any, created?: number): boolean {
  const since = Date.parse(dispatch?.started_at || "")
  return !!(created && since && created < since)
}

// A report is handled once. Two deliveries of one can land in the same millisecond the retry began
// in, too close for its age to tell them apart, so a run also remembers the stamp of the last report
// of each kind it handled. Kept on the run, it holds across plugin instances as well.
type Report = "end" | "failed" | "interrupted"
function alreadyHandled(state: any, kind: Report, created?: number): boolean {
  return created != null && state.handled?.[kind] === created
}
function noteHandled(state: any, kind: Report, created?: number) {
  if (created == null) return
  state.handled = { ...(state.handled || {}), [kind]: created }
}

export async function onSessionError(dir: string, childID: string, error: any, created?: number) {
  const slug = await resolveSlug(dir, undefined, childID)
  if (!slug) return
  await withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    if (!state || !state.dispatch || state.dispatch.child_session_id !== childID || predates(state.dispatch, created) || alreadyHandled(state, "failed", created)) return
    noteHandled(state, "failed", created)
    clearWatchdog(childID)
    await retryOrFail(dir, state, state.dispatch, `session_error${error?.type ? `: ${error.type}` : ""}`)
  })
}

// A dispatched turn was interrupted (session.execution.interrupted). Of the host's reasons,
// `superseded` (a newer prompt replaced the turn) and `shutdown` are left to the replacement turn
// and to recovery; `inactivity` (the host's own timeout) is handled like the plugin's watchdog; and
// `user` is the user stopping this agent, so the run pauses, instead of the idle that follows
// being read as a stall and the agent restarted behind their back.
//
// A report can also arrive for a turn the plugin already replaced: the plugin interrupts a session
// and retries it under one lock hold, so the event is waiting when the new dispatch is in flight.
// It is older than that dispatch, and belongs to the earlier turn.
export async function onSessionInterrupted(dir: string, childID: string, reason: string, created?: number) {
  const slug = await resolveSlug(dir, undefined, childID)
  if (!slug) return
  await withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    const d = state?.dispatch
    if (!state || !d || d.child_session_id !== childID || predates(d, created) || alreadyHandled(state, "interrupted", created)) return
    noteHandled(state, "interrupted", created)
    // A reason the plugin does not know (or none) is not guessed at: the watchdog still covers the turn.
    if (reason !== "user" && reason !== "inactivity") return
    clearWatchdog(childID)
    forgetShellCall(childID)
    reap(`CRUCIBLE_SESSION=${childID}`)
    if (reason === "inactivity") {
      await retryOrFail(dir, state, d, "inactivity_timeout")
      return
    }
    state.dispatch = null
    state.paused = true
    state.paused_reason = "user_interrupt"
    // The resumed turn is told its previous one ended early, and gets one chance before dispatch_stalled.
    state.stall_count = Math.max(state.stall_count || 0, 1)
    await saveState(dir, state)
    await notify(dir, `Crucible ${state.slug}: paused — you interrupted the ${d.role}. Call design_resume to continue.`, "warning")
  })
}

// A managed child session was deleted; forget it and re-drive any in-flight turn.
export async function onSessionDeleted(dir: string, sessionID: string) {
  forgetShellCall(sessionID)
  const slug = await resolveSlug(dir, undefined, sessionID)
  if (!slug) return
  await withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    if (!state || !(state.managed_sessions || []).includes(sessionID)) return
    clearWatchdog(sessionID)
    reap(`CRUCIBLE_SESSION=${sessionID}`)
    for (const [role, id] of Object.entries(state.sessions || {})) if (id === sessionID) delete state.sessions[role]
    state.managed_sessions = state.managed_sessions.filter((id: string) => id !== sessionID)
    if (state.dispatch?.child_session_id === sessionID) {
      await retryOrFail(dir, state, state.dispatch, "session_deleted")
      return
    }
    await saveState(dir, state)
  })
}

// Sessions the server reports as running, or null if it cannot say.
async function busySessions(dir: string): Promise<Set<string> | null> {
  const client = api(dir)
  if (!client?.session?.active) return null
  try {
    const map = await client.session.active()
    if (!map || typeof map !== "object") return null
    return new Set(Object.keys(map))
  } catch {
    return null
  }
}

// Recover this worktree's runs left with an in-flight dispatch after a reload/crash.
export async function recoverRuns(dir: string) {
  await pruneRegistry()
  const runs = await registryRuns(dir)
  const busy = await busySessions(dir)
  for (const { slug } of runs) {
    try {
      await withLock(await lockForRun(dir, slug), async () => {
        const state = await readState(dir, slug)
        if (!state || !state.dispatch) return
        if (await stoppedByParent(dir, state)) return
        if (TERMINAL.has(state.phase)) {
          state.dispatch = null
          await saveState(dir, state)
          return
        }
        const d = state.dispatch
        const started = Date.parse(d.started_at || "") || 0
        const age = started ? Date.now() - started : Number.POSITIVE_INFINITY
        const window = effectiveWatchdogMs(state, dir)
        // A turn is alive only if its session is still running.
        const alive = !!d.child_session_id && (busy ? busy.has(d.child_session_id) : age <= window)
        if (alive) {
          armWatchdog(dir, slug, d.child_session_id, window)
          return
        }
        // A turn that did finish its work before the restart is not a stall.
        const advanced = state.phase !== d.phase || state.design_revision !== d.revision
        state.dispatch = null
        state.stall_count = advanced ? 0 : (state.stall_count || 0) + 1
        if (state.stall_count > 3) {
          await failRun(dir, state, "recovered_stale_dispatch")
          return
        }
        await saveState(dir, state)
        await advance(dir, slug)
      })
    } catch {
    }
  }
  // Re-pump decompose roots so a crash between child creation and dispatch heals.
  for (const { slug } of runs) {
    try {
      const st = await readState(dir, slug)
      if (st?.decompose && (st.subsystems || []).length) {
        await withLock(await lockForRun(dir, slug), () => pumpChildren(dir, slug))
      }
    } catch {
    }
  }
  // Re-surface decomposition holds and pending escalations after a restart.
  for (const { slug } of runs) {
    try {
      await withLock(await lockForRun(dir, slug), async () => {
        const st = await readState(dir, slug)
        if (!st || st.paused || TERMINAL.has(st.phase)) return
        if (st.phase === "awaiting_decomposition" && st.decomposition_ready) {
          await promptReferee(
            dir,
            st.session_id,
            `Crucible run '${st.slug}' is holding in awaiting_decomposition with a valid ${relDesignDir(dir, st.slug)}/decomposition.json. Read it and call the \`question\` tool NOW (Approve / Edit / Cancel) before calling design_decompose with { slug: "${st.slug}" }.`,
          )
        }
        // Drop escalations whose finding no longer exists before re-surfacing.
        withdrawStaleEscalations(st)
        const pending = pendingEscalations(st)
        if (pending.length) {
          for (const e of pending) e.notified = false
          await notifyEscalations(dir, st)
        }
        await saveState(dir, st)
      })
    } catch {
    }
  }
}
