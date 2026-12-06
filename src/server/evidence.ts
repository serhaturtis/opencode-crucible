// What an evidence record is tied to: the shell run behind it, the git revision, the script, the environment, and which dispatched agent is calling.

import * as fs from "node:fs/promises"
import * as path from "node:path"
import * as os from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash } from "node:crypto"
import { SHELL_OUTPUT_CAP, SHELL_RUNS_KEPT, shellKey, shellOriginals, shellRuns, withLock } from "./state"
import { evidenceProblem, normalizeSlug } from "../core.ts"
import { appendCommand, appendRefusal, boundRunsIn, lockForRun, readState, resolveSlug, resolveSlugStrict, unreadableState } from "./store"

// Extract the text output and exit code from a V2 shell tool result.
export function shellResult(result: any): { output: string; exit: number | null } {
  const exitOf = (value: any) => (typeof value?.exit === "number" ? value.exit : null)
  const out = result?.output
  if (typeof out === "string") return { output: out, exit: exitOf(result?.metadata) }
  if (out && typeof out === "object") return { output: String(out.output ?? ""), exit: exitOf(out) ?? exitOf(result?.metadata) }
  const content = Array.isArray(result?.content)
    ? result.content.map((part: any) => (typeof part === "string" ? part : part?.text || "")).join("\n")
    : typeof result?.content === "string"
      ? result.content
      : ""
  return { output: content, exit: exitOf(result?.metadata) }
}

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex")
}

// Best-effort git identity for an evidence record. A dirty tree is not the tagged
// commit, so its tag is the explicit `working-tree` marker (with branch/base SHA)
// rather than an exact-match tag. Never fails the record: outside a repository all
// fields are null.
type GitState = {
  commit: string | null
  base_commit: string | null
  tag: string | null
  branch: string | null
  dirty: boolean | null
}

// A subprocess run without blocking the host's event loop (git status is O(worktree) on a big repository).
export const execFileAsync = promisify(execFile)

export async function gitState(dir: string): Promise<GitState> {
  const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd: dir, encoding: "utf8", timeout: 3000, maxBuffer: 8 << 20 })).stdout.trim()
  try {
    const [head, branch] = await Promise.all([git("rev-parse", "HEAD"), git("rev-parse", "--abbrev-ref", "HEAD")])
    const commit = head || null
    let dirty: boolean | null = null
    try {
      dirty = (await git("status", "--porcelain")) !== ""
    } catch {
      dirty = null
    }
    let tag: string | null = null
    if (commit && dirty === false) {
      try {
        tag = await git("describe", "--tags", "--exact-match")
      } catch {
        tag = null
      }
    }
    return { commit, base_commit: commit, tag: tag || (commit ? "working-tree" : null), branch: branch || null, dirty }
  } catch {
    return { commit: null, base_commit: null, tag: null, branch: null, dirty: null }
  }
}

// The script an evidence command names, hashed from its bytes; inline commands are
// hashed as text. This makes an executable record reproducible after the run.
export async function scriptInfo(dir: string, command: string | undefined): Promise<{ script_digest: string | null; script_path: string | null }> {
  if (!command) return { script_digest: null, script_path: null }
  // Follow the common `cd <dir> && python3 script.py` shape so the digest names the
  // script, not just the wrapper command. Quotes are accepted around the directory.
  const cd = /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(command)
  const base = cd ? path.resolve(dir, cd[1] || cd[2] || cd[3]) : dir
  const match = /([A-Za-z0-9_./-]+\.(?:py|sh|mjs|js|ts))/.exec(command)
  if (match) {
    const file = path.isAbsolute(match[1]) ? match[1] : path.resolve(base, match[1])
    try {
      const bytes = await fs.readFile(file)
      const relative = path.relative(dir, file)
      const shown = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file
      return { script_digest: sha256(bytes), script_path: shown }
    } catch {
      // A missing script path falls back to hashing the command itself.
    }
  }
  return { script_digest: sha256(command), script_path: "inline" }
}

// Toolchains an evidence command may have run under. Each is probed once (in parallel, off the event
// loop) and omitted when absent, rather than a shortlist chosen for one project.
const EVIDENCE_TOOLS = ["rustc", "cargo", "go", "python3", "node"]

let environmentPromise: Promise<Record<string, string>> | null = null

// The environment an evidence record was produced in. Never rejects: a record is not lost for a probe.
export function environmentInfo(): Promise<Record<string, string>> {
  environmentPromise ||= (async () => {
    const arch = os.arch() === "x64" ? "x86_64" : os.arch() === "arm64" ? "aarch64" : os.arch()
    // The runtime the plugin itself runs on. Under Bun, process.version is Bun's Node-compatibility
    // target, not a Node that ran anything, so it is not reported as a Node version.
    const env: Record<string, string> = {
      os: os.type(),
      arch,
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
    }
    await Promise.all(
      EVIDENCE_TOOLS.map(async (tool) => {
        try {
          // "rustc 1.99.1 (hash date)" or "go version go1.22.3 linux/amd64" -> the version token.
          env[tool] = (await execFileAsync(tool, ["--version"], { encoding: "utf8", timeout: 3000 })).stdout.match(/\d[\w.-]*/)?.[0] || "unknown"
        } catch {
          // Tool absent: omit it rather than inventing a version.
        }
      }),
    )
    return env
  })().catch(() => ({ os: os.type(), arch: os.arch() }))
  return environmentPromise
}

// The run and role of a dispatched child session, or null for any other session.
export async function callerRun(dir: string, sessionID: string | undefined) {
  if (!sessionID) return null
  for (const r of await boundRunsIn(dir, sessionID)) {
    const state = await readState(dir, r.slug)
    if (!state || !(state.managed_sessions || []).includes(sessionID)) continue
    const role = (Object.entries(state.sessions || {}).find(([, id]) => id === sessionID)?.[0] as string) || null
    return { slug: r.slug, role, state }
  }
  return null
}

// Protocol hard rules: a dispatched Architect/Falsifier may use only its own role's tools on its own run.
export async function assertCaller(dir: string, sessionID: string | undefined, toolName: string, roles: string[], targetSlug?: string) {
  const caller = await callerRun(dir, sessionID)
  if (!caller) return
  if (!caller.role || !roles.includes(caller.role)) {
    const who = caller.role ? `the ${caller.role}` : "a dispatched agent"
    throw new Error(`${toolName} is not available to ${who} of run '${caller.slug}' (${roles.length ? `${roles.join("/")} only` : "Referee only"}).`)
  }
  if (targetSlug && targetSlug !== caller.slug) throw new Error(`The ${caller.role} of run '${caller.slug}' cannot act on run '${targetSlug}'.`)
}

// Resolve, lock, read, then run a mutating callback under the run lock.
export async function lockedState(
  dir: string,
  explicit: string | undefined,
  sessionID: string | undefined,
  fn: (slug: string, state: any) => Promise<any>,
  access?: { tool: string; roles: string[] },
) {
  const slug = await resolveSlugStrict(dir, explicit, sessionID)
  if (!slug) throw new Error("No active Crucible run for this session. Call design_start first.")
  if (access) await assertCaller(dir, sessionID, access.tool, access.roles, slug)
  return withLock(await lockForRun(dir, slug), async () => {
    const state = await readState(dir, slug)
    if (!state) throw await unreadableState(dir, slug)
    return fn(slug, state)
  })
}

// The `tool.execute.after` hook: what the shell actually printed and exited with, for evidence.
// The most of a command kept in the trace.
const COMMAND_CHARS = 2000

export async function captureShellRun(dir: string, event: any): Promise<void> {
  if (String(event?.tool).toLowerCase() !== "shell") return
  const caller = await callerRun(dir, event.sessionID)
  if (!caller) return
  const key = shellKey(event.sessionID, String(event.id))
  const original = shellOriginals.get(key)
  shellOriginals.delete(key)
  const command = original ?? String((event.input as any)?.command ?? "").trim()
  const result = shellResult(event.status === "completed" ? event.result : undefined)
  const runs = shellRuns.get(event.sessionID) || []
  runs.push({ command, output: result.output.slice(0, SHELL_OUTPUT_CAP), exit: result.exit, at: Date.now() })
  shellRuns.set(event.sessionID, runs.slice(-SHELL_RUNS_KEPT))
  // Note the command for the record: its text, its exit status, and whether that status is the
  // check's own (a trailing echo, a pipe) or its output reported a failure. No output is kept.
  await appendCommand(dir, caller.slug, {
    session: event.sessionID,
    role: caller.role,
    round: caller.state.round,
    turn: caller.state.dispatch?.attempt_id ?? null,
    command: command.slice(0, COMMAND_CHARS),
    exit: result.exit,
    output_bytes: result.output.length,
    problem: evidenceProblem({ command, exit_code: result.exit ?? null, output_preview: result.output.slice(0, 2000) }),
  })
}

// A tool call the plugin refused is written to the run's refusal log: the reason goes back to the
// agent and would otherwise leave no trace of the friction the rules cause.
export async function recordRefusal(
  dir: string,
  tool: string,
  input: any,
  sessionID: string | undefined,
  refusal: { error: unknown; problems?: string[] },
): Promise<void> {
  try {
    const caller = await callerRun(dir, sessionID)
    const slug = caller?.slug ?? (input?.slug ? normalizeSlug(input.slug) : await resolveSlug(dir, undefined, sessionID))
    if (!slug) return
    const state = await readState(dir, slug)
    if (!state) return // a run that does not exist gets no directory just for a log
    // What was refused, trimmed: a verdict or a response can be long, and its head is what matters.
    const trimmed = Object.fromEntries(Object.entries(input ?? {}).map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 300) : value]))
    await appendRefusal(dir, slug, {
      tool,
      role: caller?.role || "referee",
      session: sessionID || null,
      round: state?.round ?? null,
      phase: state?.phase ?? null,
      error: typeof refusal.error === "string" ? refusal.error : String(refusal.error ?? "refused"),
      ...(refusal.problems?.length ? { problems: refusal.problems } : {}),
      input: trimmed,
    })
  } catch {
    // never fail the call over its own log
  }
}
