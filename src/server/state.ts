// Process-wide state, per-worktree plugin options, and the run lock. Every other server module is built on this one; it depends on none of them.

import * as path from "node:path"

const WATCHDOG_DEFAULT_MS = 10 * 60 * 1000

// While a tool call runs (e.g. a long benchmark) silence is expected for longer.
export const TOOL_WATCHDOG_MS = 30 * 60 * 1000

const WATCHDOG_SWEEP_DEFAULT_MS = 30 * 1000

export const BUSY_GRACE_MS = 5000

// How often a live turn's activity is written to its run state (for the TUI).
const HEARTBEAT_PERSIST_MS = 60 * 1000

// The most of one shell call's output held for evidence (the host truncates tool output well below this).
export const SHELL_OUTPUT_CAP = 256 * 1024

// How many of a session's most recent shell runs are held for evidence. A command older than that
// can no longer be recorded, which the tool and the protocol say.
export const SHELL_RUNS_KEPT = 20

// Identical shell calls a dispatched agent may make in one turn before the repeat is refused.
export const MAX_IDENTICAL_SHELL_CALLS = 3

// Bus events that prove a dispatched child session is still alive.
export const WATCHDOG_ACTIVITY_EVENTS = new Set([
  "session.status",
  "session.retry.scheduled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compacted",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.delta",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.input.ended",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "permission.replied",
])

const SHELL_POLICIES = new Set(["guarded", "allow", "ask"])

// The plugin context (the host's per-location API) and options are keyed by worktree: one
// process can host several locations, each with its own plugin instance.
export const CONTEXTS = new Map<string, any>()

// Plugin options are per worktree too: one process can host several locations with different settings.
export const OPTIONS = new Map<string, any>()

export const options = (dir: string) => OPTIONS.get(path.resolve(dir)) || {}

// The V2 plugin context for a worktree (set when that worktree's plugin instance loads).
export function api(dir: string) {
  return CONTEXTS.get(path.resolve(dir))
}

// child session id -> the last time it showed activity, plus where its run lives.
export type Watchdog = { last: number; persisted: number; dir: string; slug: string; timeout: number; tools: Set<string>; pending: Set<string>; started: boolean }
export const watchdogs = new Map<string, Watchdog>()

// A permission prompt pauses the inactivity clock from the moment it arrives, and only the reply to
// that prompt resumes it: several can be pending at once, and answering one leaves the others. The
// rule lives here, behind one surface, since it is written from the event loop, from the guard and
// from the reply handler.
export function pauseWatchdog(childID: string, requestID?: string) {
  const w = watchdogs.get(childID)
  if (w) w.pending.add(requestID ?? "*")
}

export function resumeWatchdog(childID: string, requestID?: string) {
  const w = watchdogs.get(childID)
  if (!w) return
  // A prompt that came without an id cannot be matched to its reply: any reply ends that wait.
  if (requestID == null || w.pending.has("*")) w.pending.clear()
  else w.pending.delete(requestID)
}

export const lastCompacted = new Map<string, number>()

export const advancing = new Set<string>()

const chains = new Map<string, Promise<any>>()

export const recoveredDirs = new Set<string>()

// Plugin-level default inactivity window, overridable by a run's `watchdog_ms`.
function watchdogMs(dir: string) {
  const n = Number(options(dir).watchdogMs)
  return Number.isFinite(n) && n > 0 ? n : WATCHDOG_DEFAULT_MS
}

export function effectiveWatchdogMs(state: any, dir: string) {
  const n = Number(state?.watchdog_ms)
  return Number.isFinite(n) && n > 0 ? n : watchdogMs(dir)
}

// A knob that governs one process-wide timer (the sweeper, the heartbeat): the smallest value any
// loaded worktree configured, so the strictest setting is honored.
function processWideMs(key: "watchdogSweepMs" | "heartbeatMs", fallback: number) {
  let best = fallback
  for (const opts of OPTIONS.values()) {
    const n = Number(opts?.[key])
    if (Number.isFinite(n) && n > 0 && n < best) best = n
  }
  return best
}

// Sweeper interval for silent dispatches (test-only knob).
export const watchdogSweepMs = () => processWideMs("watchdogSweepMs", WATCHDOG_SWEEP_DEFAULT_MS)

// How often a live turn's activity is persisted for the TUI.
export const heartbeatMs = () => processWideMs("heartbeatMs", HEARTBEAT_PERSIST_MS)

// The run's shell policy, else the plugin's `shellPolicy` option, else guarded.
export function effectiveShellPolicy(state: any, dir: string) {
  if (SHELL_POLICIES.has(state?.shellPolicy)) return state.shellPolicy
  const plugin = options(dir).shellPolicy
  return SHELL_POLICIES.has(plugin) ? plugin : "guarded"
}

// Serialize all state mutations for a run so the scheduler and tools cannot interleave a read-modify-write.
export function lockKey(dir: string, slug: string) {
  return `${path.resolve(dir)}::${slug}`
}

export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) || Promise.resolve()
  const run = prev.then(fn, fn) as Promise<T>
  const settled = run.then(
    () => {},
    () => {},
  )
  chains.set(key, settled)
  settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key)
  })
  return run
}

// Recent shell runs per dispatched session, so executable evidence is what the agent really ran, not what it typed.
export const shellRuns = new Map<string, Array<{ command: string; output: string; exit: number | null; at: number }>>()

// Bus events that mark a compaction in a dispatched session (the host's names; `session.compacted`
// is kept for older hosts).
export const COMPACTION_EVENTS = new Set(["session.compaction.started", "session.compaction.ended", "session.compacted"])

// The command the agent wrote for a shell call, before the plugin's rewrites (labels, marker env).
export const shellOriginals = new Map<string, string>()

export const shellKey = (sessionID: string, callID: string) => `${sessionID}\u0000${callID}`
// A session's turn is over: drop what was captured for it, including the originals of shell calls
// whose after-hook never fired (an aborted call), so nothing lingers for the next turn.
export function forgetShellCall(sessionID: string) {
  shellRuns.delete(sessionID)
  for (const key of shellOriginals.keys()) if (key.startsWith(`${sessionID}\u0000`)) shellOriginals.delete(key)
}
