// Child-agent guards: scratch directories, permission rules, the file and shell guards.

import * as path from "node:path"
import * as os from "node:os"
import { destructiveReason, withinDir } from "../core.ts"
import { callerRun, recordRefusal } from "./evidence"
import { designDir, relDesignDir } from "../paths.ts"
import { notify } from "./reporting"
import { MAX_IDENTICAL_SHELL_CALLS, api, effectiveShellPolicy, shellKey, shellOriginals, shellRuns, watchdogs } from "./state"

// Times this exact command already ran in the dispatched session's current turn (the loop guard's count).
function identicalShellCalls(state: any, sessionID: string, command: string): number {
  const since = state.dispatch?.child_session_id === sessionID ? Date.parse(state.dispatch.started_at) : NaN
  return (shellRuns.get(sessionID) || []).filter((r) => r.command === command && (Number.isNaN(since) || r.at >= since)).length
}

// opencode's own temp dir (Global.Path.tmp): the agents' scratch area, allowed for writes and outside-directory access.
const SCRATCH_DIR = path.join(os.tmpdir(), "opencode")

export const runScratch = (slug: string) => path.join(SCRATCH_DIR, "crucible", slug)

// Where opencode stores full outputs of truncated tool results, which agents must be able to read.
const TOOL_OUTPUT_DIR = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode", "tool-output")

// POSIX shell-quote a value.
export const shq = (value: any) => `'${String(value).replace(/'/g, `'\\''`)}'`

// V2 permission resources use forward slashes on every platform.
const slash = (value: string) => value.split(path.sep).join("/")

// Child-session permission rules for a shell policy. Unattended policies never leave an "ask": nobody could answer it.
export function sessionPermissions(policy: string) {
  const prompt = policy === "ask"
  const outside = policy === "allow" ? "allow" : prompt ? "ask" : "deny"
  return [
    { action: "shell", resource: "*", effect: prompt ? "ask" : "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: outside },
    { action: "external_directory", resource: slash(path.join(SCRATCH_DIR, "*")), effect: "allow" },
    { action: "external_directory", resource: slash(path.join(TOOL_OUTPUT_DIR, "*")), effect: "allow" },
    { action: "read", resource: "*.env", effect: prompt ? "ask" : "deny" },
    { action: "read", resource: "*.env.*", effect: prompt ? "ask" : "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]
}

// A prompt raised in a dispatched session: unattended runs reject it at once; "ask" runs wait for the user.
export async function onPermissionAsked(dir: string, p: any) {
  const sid = p?.sessionID
  if (!sid || !p?.id) return
  // The watchdog was paused when the prompt arrived (handleBusEvent). Only an interactive run
  // keeps it paused; every other outcome below resumes it, since the agent's turn goes on.
  const resume = () => {
    const w = watchdogs.get(sid)
    if (w) w.waiting = false
  }
  const caller = await callerRun(dir, sid)
  if (!caller) {
    resume()
    return
  }
  const what = `${p.action} ${(p.resources || []).filter(Boolean).join(" ")}`.trim()
  if (effectiveShellPolicy(caller.state, dir) === "ask") {
    await notify(dir, `Crucible ${caller.slug}: the ${caller.role || "agent"} is waiting for your permission (${what})`, "warning")
    return
  }
  resume()
  // A rejection with feedback lets the agent continue its turn.
  const feedback = `Refused automatically: this unattended run allows no ${p.action} prompts. ${p.action === "external_directory" ? `Work inside the project or ${SCRATCH_DIR} instead.` : "Take another route."} Continue your task.`
  try {
    await api(dir)?.permission?.reply?.({ sessionID: sid, requestID: p.id, decision: "reject", message: feedback })
  } catch {
  }
  await recordRefusal(dir, `permission:${p.action}`, { resources: p.resources }, sid, { error: feedback })
  await notify(dir, `Crucible ${caller.slug}: rejected a ${what} prompt for the ${caller.role || "agent"} (unattended run)`, "info")
}

// The V2 replacement for the V1 `tool.execute.before` guard: a dispatched session's shell/edit
// actions are re-decided here, where a denial with a message is visible to the model.
export async function onPermissionEvaluate(dir: string, event: any) {
  const caller = await callerRun(dir, event?.sessionID)
  if (!caller) return
  const policy = effectiveShellPolicy(caller.state, dir)
  if (event.action === "shell") {
    // The blocklist and the loop guard hold under every policy: `allow` changes where an agent may
    // write, not what it may run.
    for (const cmd of event.resources || []) {
      const reason = destructiveReason(String(cmd))
      if (!reason) continue
      event.effect = "deny"
      event.message = `Crucible guard: ${reason} is blocked (read-only git such as status, log, diff and show is allowed).`
      // A refusal by the plugin's own guard is friction too, and the only place it is recorded.
      await recordRefusal(dir, "shell", { command: String(cmd) }, event.sessionID, { error: event.message })
      return
    }
    // A loop guard: an identical command run again and again within one turn is refused.
    const command = String(event.resources?.[0] ?? "").trim()
    if (command && identicalShellCalls(caller.state, event.sessionID, command) >= MAX_IDENTICAL_SHELL_CALLS) {
      event.effect = "deny"
      event.message = `Crucible guard: this exact command has already run ${MAX_IDENTICAL_SHELL_CALLS} times this turn. Use its earlier result, or change the command.`
      await recordRefusal(dir, "shell", { command }, event.sessionID, { error: event.message })
    }
    return
  }
  if (event.action === "edit") {
    for (const file of event.resources || []) {
      const problem = fileGuard(dir, caller, file, policy)
      if (problem) {
        event.effect = "deny"
        event.message = `Crucible guard: ${problem}`
        await recordRefusal(dir, "edit", { file: String(file) }, event.sessionID, { error: event.message })
        return
      }
    }
  }
}

// The user answered a permission prompt: the turn is active again, so the watchdog resumes.
export function onPermissionReplied(sessionID: string) {
  const w = watchdogs.get(sessionID)
  if (w) w.waiting = false
}

// Protocol hard rules for files: state only via design_* tools, writes only inside the run dir.
// Protocol hard rules for files: state only via design_* tools, writes only inside the run dir.
// Under the `allow` policy a write anywhere else is permitted too; the plugin's own state and the
// roles' ownership of the run's files are not policy-dependent.
function fileGuard(dir: string, caller: { slug: string; role: string | null }, file: string, policy: string): string | null {
  const abs = path.resolve(dir, file)
  if (withinDir(abs, SCRATCH_DIR)) return null
  const runDir = designDir(dir, caller.slug)
  const relative = path.relative(runDir, abs)
  if (relative.split(path.sep).includes(".crucible")) return "run state under .crucible/ is written only by the design_* tools."
  const outside = relative.startsWith("..") || path.isAbsolute(relative)
  if (outside && policy === "allow") return null
  if (outside) return `the ${caller.role || "agent"} of run '${caller.slug}' may only write inside its own run directory (${relDesignDir(dir, caller.slug)}) or ${SCRATCH_DIR}.`
  const name = relative.split(path.sep).join("/")
  if (caller.role === "falsifier" && ((/\.md$/i.test(name) && name !== "07-review-log.md") || name === "decomposition.json")) {
    return "the Falsifier never edits design artifacts; it writes only 07-review-log.md (submit findings with design_submit_verdict)."
  }
  if (caller.role === "architect" && ["00-brief.md", "01-requirements.md", "07-review-log.md", "08-open-issues.md"].includes(name)) {
    return `${name} is owned by the ${name === "07-review-log.md" ? "Falsifier" : "plugin"}; the Architect edits the design artifacts only.`
  }
  return null
}

// The `tool.execute.before` hook for a shell call: only plugin-dispatched sessions are touched.
// The command the agent wrote is kept so evidence can be matched to it, containers are labelled so
// cleanup can find them (the daemon, not the shell, starts them), and every process the turn starts
// carries a marker so killMarked can reap it (POSIX shells only).
export async function rewriteShellCommand(dir: string, event: any): Promise<void> {
  if (String(event?.tool).toLowerCase() !== "shell") return
  const input = event.input as any
  if (!input || typeof input.command !== "string") return
  const caller = await callerRun(dir, event.sessionID)
  if (!caller) return
  shellOriginals.set(shellKey(event.sessionID, String(event.id)), input.command.trim())
  const labels = `--label crucible.session=${event.sessionID} --label crucible.worktree=${shq(dir)}`
  input.command = input.command.replace(/\b((?:docker|podman)(?:\s+container)?\s+run)\b/g, `$1 ${labels.replace(/\$/g, "$$$$")}`)
  if (process.platform !== "win32") {
    input.command = `export CRUCIBLE_SESSION=${shq(event.sessionID)} CRUCIBLE_WORKTREE=${shq(dir)} CRUCIBLE_SCRATCH=${shq(runScratch(caller.slug))}; ${input.command}`
  }
}
