import { createHash } from "node:crypto"
import * as path from "node:path"
import {
  ACCEPTED_TERMINAL,
  GATE_SEVERITIES,
  PENDING_ESCALATION,
  TERMINAL,
  allEscalations,
  isAcceptedTerminal,
  isCited,
  isGating,
  isPendingEscalation,
  isSettled,
  pendingEscalationsOf,
} from "./shared.ts"
import { SHELLS, base as baseName, eachList, eachPipeline, eachSimple, parse, resolve, run as programOf, scripts } from "./shell.ts"
import type { Item, List, Pipeline, Run, Simple, Word } from "./shell.ts"

// Shared with the TUI (which loads it as source); re-exported so that `core` remains the rules
// engine's single entry point.
export {
  ACCEPTED_TERMINAL,
  GATE_SEVERITIES,
  PENDING_ESCALATION,
  SETTLED,
  TERMINAL,
  allEscalations,
  isAcceptedTerminal,
  isCited,
  isGating,
  isPendingEscalation,
  isSettled,
  pendingEscalationsOf,
} from "./shared.ts"

// Crucible core: pure state, validation, and convergence logic (no opencode imports, no I/O).

export const SCHEMA_VERSION = 5

export const STRONG_EVIDENCE = new Set(["executable", "authoritative", "model_checked"])
export const EVIDENCE_CLASSES = new Set([...STRONG_EVIDENCE, "structured_argument", "belief"])
export const VERIFICATIONS = new Set(["hypothesis", "supported", "verified", "disputed"])
export const SEVERITIES = new Set(["blocker", "major", "minor"])
export const CATEGORIES = new Set([
  "requirement_gap",
  "contradiction",
  "ambiguity",
  "reliability",
  "security",
  "scale",
  "cost",
  "operability",
  "data",
  "evolvability",
  "other",
])
export const DISPOSITIONS = new Set(["fix", "rebut", "accept_risk", "simplify", "wont_fix"])
export const PRIORITIES = new Set(["must", "should", "could", "wont"])
export const PRESETS = ["fast", "standard", "deep", "exhaustive"]
export const REQUIRED_DIMENSIONS = ["requirements", "security", "scale", "cost", "operability", "failure", "data", "evolvability"]

// How a guard reads the place a command runs in: the variables the host sets for the agent, and the
// directories that are its own, where removing a tree is ordinary housekeeping.
export type GuardEnv = { vars?: Record<string, string>; own?: string[] }

// System tools that take the machine or a disk down. Matched only as the program of a simple
// command, so reading about them (`grep -rn shutdown docs/`, `ls .git hooks`) is never refused.
const SYSTEM_TOOLS = /^(shutdown|reboot|poweroff|halt|mkfs(\.\w+)?|wipefs)$/
const SYSTEMCTL_TARGETS = new Set(["reboot", "poweroff", "halt", "suspend", "hibernate", "kexec"])
// Programs that destroy, used for what `find -exec` runs.
const DESTRUCTIVE_PROGRAMS = new Set(["rm", "rmdir", "mv", "chmod", "chown", "shred", "truncate", "dd", "mkfs", "mkswap", "wipefs"])
const BLOCK_DEVICE = String.raw`(?:sd|nvme|vd|mmcblk|xvd|hd)`
const DOWNLOADERS = new Set(["curl", "wget"])
const CODE_RUNNERS = new Set([...SHELLS, "eval", "source", "."])
const FORK_BOMB = /:\(\)\s*\{.*\};:/
const STATE_DIR = ".crucible"

// A path as a guard reads it: every variable it names expanded, `.` dropped and `..` resolved where
// that is lexical. `own` is one of the agent's own directories, `home` starts at `~`, and `unknown`
// begins with a variable nobody assigned.
type Place = { kind: "own" | "home" | "absolute" | "relative" | "unknown"; segments: string[]; raw: string }
function place(word: string, vars: Record<string, string>, own: string[]): Place {
  const { text, unknown } = resolve(word, vars)
  if (unknown && text.startsWith("$")) return { kind: "unknown", segments: [], raw: text }
  const segments = lexical(text)
  // Containment is decided on the resolved path: `$SCRATCH/../r2` is not inside the scratch directory.
  const absolute = text.startsWith("/") ? "/" + segments.join("/") : ""
  const inOwn = own.filter(Boolean).some((root) => {
    const r = "/" + lexical(root).join("/")
    return absolute === r || absolute.startsWith(r.replace(/\/$/, "") + "/")
  })
  return { kind: inOwn ? "own" : text.startsWith("~") ? "home" : text.startsWith("/") ? "absolute" : "relative", segments, raw: text }
}
// The segments of a path: empty ones and `.` dropped, `..` resolved where an earlier segment can absorb it.
function lexical(text: string): string[] {
  const segments: string[] = []
  for (const part of text.split("/")) {
    if (part === "" || part === ".") continue
    if (part === ".." && segments.length && segments.at(-1) !== "..") segments.pop()
    else segments.push(part)
  }
  return segments
}
const isDevice = (p: Place) => p.segments[0] === "dev" && new RegExp(String.raw`^` + BLOCK_DEVICE).test(p.segments[1] ?? "")
const isState = (p: Place) => p.segments.some((s) => s.toLowerCase() === STATE_DIR)
const emptySize = (args: string[]) =>
  args.some((a, i) => (a === "-s" || a === "--size") && /^0/.test(args[i + 1] ?? "")) || args.some((a) => /^(-s0|-s=0|--size=0)$/.test(a))

// Why an agent may not write to a path: a disk device, or the plugin's own state.
function writeReason(p: Place): string | null {
  // The plugin's state is never the agent's, not even inside its own run directory.
  if (isState(p)) return `it writes the plugin's own state under ${STATE_DIR}/`
  if (p.kind === "own") return null
  if (isDevice(p)) return "it writes to a disk device"
  return null
}

// Why an agent may not remove a path.
function removalReason(p: Place): string | null {
  if (p.kind === "own") return null
  if (p.kind === "unknown") return "it removes a path held in a variable the guard cannot read"
  if (p.kind === "home") return "it removes a home directory"
  if (p.segments.includes(".git")) return "it removes the repository's own .git"
  // `.` and `..` on their own: a leading `..` keeps a segment where `x/..` resolves to nothing.
  const bare = p.raw.replace(/\/+$/, "")
  if (p.kind === "relative" && bare === "..") return "it removes the working directory's parent"
  if (p.kind === "relative" && (bare === "." || !p.segments.length)) return "it removes the working directory"
  if (p.kind === "absolute") return p.segments.length ? "it removes an absolute path outside its own directories" : "it removes the filesystem root"
  if (/^[*?]/.test(p.raw)) return "it removes everything that matches in the working directory"
  return null
}

// What `rm` is pointed at: its arguments once the options are past (`--` ends them).
const rmTargets = (args: Word[]): string[] => {
  const targets: string[] = []
  let options = true
  for (const w of args) {
    if (options && w.text === "--") options = false
    else if (options && w.text.startsWith("-") && w.text !== "-") continue
    else targets.push(w.text)
  }
  return targets
}

// The only git a design agent may run: read-only, so it never touches the user's index, branches,
// worktree or history.
const READ_ONLY_GIT = new Set([
  "status", "log", "diff", "show", "blame", "grep", "ls-files", "ls-tree", "rev-parse", "rev-list", "cat-file", "describe",
  "shortlog", "version", "help", "show-ref", "merge-base", "name-rev", "diff-tree", "for-each-ref", "annotate",
  "count-objects", "check-ignore", "verify-commit", "verify-tag", "whatchanged", "range-diff", "patch-id", "cherry",
  "show-branch", "ls-remote",
])
// Options that make an otherwise read-only command run a program or write a file. (`-p` is not
// among them: after a subcommand it shows the patch, as in the common `git log -p`.)
const GIT_RUNNING_OPTION = /--open-files-in-pager|(?<=\s)-O|--output(?:\s|=|$)/
// Configuration a read-only command must not be given through -c: each of these runs a program
// during one (a status hook, an external diff, a clean or smudge filter). Paging settings are fine.
const GIT_DANGEROUS_CONFIG = /^(core\.(fsmonitor|attributesfile)|diff\.external|filter\.)/
const GIT_TAKES_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"])
const GIT_CONFIG_MUTATES = ["--add", "--unset", "--unset-all", "--replace-all", "--rename-section", "--remove-section", "--edit", "-e"]
const GIT_BRANCH_MUTATES = ["-d", "-D", "-m", "-M", "-c", "-C", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description", "--move", "--copy"]

// The subcommand of a git invocation, past its global options, and the words after it.
function gitSubcommand(words: string[]): { sub: string; rest: string[] } {
  let i = 0
  while (i < words.length) {
    if (GIT_TAKES_VALUE.has(words[i])) i += 2
    else if (words[i].startsWith("-")) i++
    else break
  }
  return { sub: words[i] ?? "", rest: words.slice(i + 1) }
}

// Whether a git subcommand, with its arguments, only reads. Beyond the read-only subcommands, the
// listing forms of the commands that can also write (`git tag -l`, `git config --get x`).
function readOnlyGit(sub: string, rest: string[]): boolean {
  if (READ_ONLY_GIT.has(sub)) return true
  const first = rest[0] ?? ""
  const positional = rest.filter((w) => !w.startsWith("-"))
  switch (sub) {
    case "remote":
      return rest.every((w) => w === "-v" || w === "--verbose") || first === "get-url" || first === "show"
    case "tag":
      return rest.length === 0 || ["-l", "--list"].includes(first) || /^-n\d*$/.test(first)
    case "config":
      if (rest.some((w) => GIT_CONFIG_MUTATES.includes(w)) || positional.some((w) => w.includes("="))) return false
      return ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--name-only", "--type", "-t", "--get-color", "--get-colorbool", "--default"].includes(first) || positional.length === 1
    case "branch":
      return !rest.some((w) => GIT_BRANCH_MUTATES.includes(w)) && (positional.length === 0 || first === "--list")
    case "stash":
    case "notes":
      return first === "list" || first === "show"
    case "reflog":
      return rest.length === 0 || first === "show"
    case "worktree":
      return first === "list"
    case "submodule":
      return first === "status" || first === "summary"
  }
  return false
}

// Why a git invocation is not read-only (null when it is).
function gitReason(args: Word[]): string | null {
  const words = args.map((w) => w.text)
  for (let i = 0; i < words.length; i++) {
    const a = words[i]
    const config = a === "-c" || a === "--config-env" ? (words[i + 1] ?? "") : a.startsWith("--config-env=") ? a.slice("--config-env=".length) : ""
    if (config && GIT_DANGEROUS_CONFIG.test(config.split("=")[0].toLowerCase())) return "a read-only git command made to run a program"
    if (GIT_TAKES_VALUE.has(a)) i++
    else if (a.startsWith("-")) {
      if (GIT_RUNNING_OPTION.test(` ${a}`)) return "a read-only git command made to run a program or write a file"
    } else break
  }
  const { sub, rest } = gitSubcommand(words)
  if (rest.some((w) => GIT_RUNNING_OPTION.test(` ${w}`))) return "a read-only git command made to run a program or write a file"
  return readOnlyGit(sub, rest) ? null : "a repository-changing git command"
}

// Why `find` is refused: it removes what it matches, or makes a destructive program do something to it.
function findReason(r: Run, vars: Record<string, string>, own: string[]): string | null {
  for (let k = 0; k < r.args.length; k++) {
    const t = r.args[k].text
    if (t === "-delete") return "find removes what it matches"
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(t)) continue
    const payload: Word[] = []
    let j = k + 1
    for (; j < r.args.length && ![";", "+", "\\;"].includes(r.args[j].text); j++) payload.push(r.args[j])
    const inner: Simple = { assignments: [], words: payload, redirects: [], nested: [], group: null }
    const program = programOf(inner, vars)
    if (program && !program.unresolved && DESTRUCTIVE_PROGRAMS.has(program.program)) return "find makes a destructive program rewrite what it matches"
    for (const script of scripts(inner)) {
      const why = firstReason(parse(script), vars, own)
      if (why) return why
    }
    k = j
  }
  return null
}

// Why a simple command is refused (null when it may run).
function simpleReason(r: Run | null, s: Simple, vars: Record<string, string>, own: string[]): string | null {
  for (const redirect of s.redirects) {
    // A redirection that writes: `>`, `>>`, `>|`, `<>`, or a descriptor duplication given a file.
    if (!redirect.target || (!redirect.op.includes(">") && redirect.op !== "<>")) continue
    if ((redirect.op === ">&" || redirect.op === "<&") && /^(\d+|-)$/.test(redirect.target.text)) continue
    const why = writeReason(place(redirect.target.text, vars, own))
    if (why) return why
  }
  if (!r) return null
  if (r.unresolved) return "its program is hidden behind an expansion the guard cannot read"
  const p = r.program
  const args = r.args.map((w) => w.text)
  const paths = args.filter((a) => !a.startsWith("-"))
  if (SYSTEM_TOOLS.test(p)) return `${p} takes the machine or a disk down`
  if (p === "systemctl" && args.some((a) => SYSTEMCTL_TARGETS.has(a))) return "systemctl would stop or restart the machine"
  if (p === "rm") {
    for (const target of rmTargets(r.args)) {
      const why = removalReason(place(target, vars, own))
      if (why) return why
    }
  }
  if (p === "truncate") return emptySize(args) ? "truncate -s 0 empties a file" : writeReason(place(paths.at(-1) ?? "", vars, own))
  if (p === "find") return findReason(r, vars, own)
  if (p === "dd") {
    if (args.some((a) => a.startsWith("if="))) return "dd copies a device or an image byte for byte (if=…)"
    for (const a of args) {
      if (!a.startsWith("of=")) continue
      const why = writeReason(place(a.slice(3), vars, own))
      if (why) return why
    }
  }
  if ((p === "chmod" || p === "chown") && args.some((a) => /^(-[rR]|--recursive)$/.test(a))) {
    if (paths.some((target) => ["absolute", "home"].includes(place(target, vars, own).kind))) return `${p} -R on a whole filesystem or a home directory`
  }
  if (p === "tee" || p === "shred") {
    for (const target of paths) {
      const why = writeReason(place(target, vars, own))
      if (why) return why
    }
  }
  if (["cp", "mv", "ln", "install", "rsync"].includes(p)) {
    const places = paths.map((a) => place(a, vars, own))
    if (places.some(isDevice)) return "it writes to a disk device"
    if (p === "ln" && places.some(isState)) return `it links the plugin's own state under ${STATE_DIR}/`
    if (p === "mv" && places.some(isState)) return `it moves the plugin's own state under ${STATE_DIR}/`
    const last = places.at(-1)
    if (last && isState(last)) return `it writes the plugin's own state under ${STATE_DIR}/`
  }
  if (p === "sed" && args.some((a) => a === "-i" || a.startsWith("-i.") || a === "--in-place" || a.startsWith("--in-place="))) {
    for (const file of paths) {
      const why = writeReason(place(file, vars, own))
      if (why) return why
    }
  }
  if (p === "git") return gitReason(r.args)
  return null
}

function firstReason(list: List, vars: Record<string, string>, own: string[]): string | null {
  let found: string | null = null
  eachSimple(list, vars, (r, _stages, s) => {
    if (!found) found = simpleReason(r, s, vars, own)
  })
  return found
}

// Whether a list of commands runs a download.
function hasDownload(list: List, vars: Record<string, string>): boolean {
  let found = false
  eachSimple(list, { ...vars }, (r) => {
    if (!found && r && !r.unresolved) found = DOWNLOADERS.has(r.program)
  })
  return found
}

// Code fetched from the network, run: a download piped into a shell, a shell reading a download's
// process substitution, or an eval of one.
function downloadReason(list: List, vars: Record<string, string>): string | null {
  let reason: string | null = null
  eachPipeline(list, (stages) => {
    if (reason || !stages.length) return
    const last = programOf(stages[stages.length - 1], vars)
    const runs = last && !last.unresolved && CODE_RUNNERS.has(last.program)
    if (runs && stages.slice(0, -1).some((s) => hasDownload({ items: [{ op: null, pipeline: { stages: [s] } }] }, vars))) reason = "it runs code fetched from the network"
  })
  eachSimple(list, { ...vars }, (r, _stages, s) => {
    if (reason || !r || r.unresolved || !CODE_RUNNERS.has(r.program)) return
    if (s.nested.some((n) => hasDownload(n, vars))) reason = "it runs code fetched from the network"
  })
  return reason
}

// Why a command is refused in a child session, or null when it is allowed. Decided on the words a
// shell would see, so `"rm" -rf /` and `r''m -rf /` are `rm`, and `echo "git push"` is an echo.
export function destructiveReason(command: string, env: GuardEnv = {}): string | null {
  const text = String(command ?? "")
  const vars: Record<string, string> = { HOME: "~/", PWD: "./", ...(env.vars || {}) }
  const own = env.own ?? []
  const list = parse(text)
  return firstReason(list, vars, own) ?? downloadReason(list, vars) ?? (FORK_BOMB.test(text) ? "a fork bomb" : null)
}

export function isDestructive(command: string, env?: GuardEnv): boolean {
  return destructiveReason(command, env) !== null
}

// Whether a command changes the repository: any git invocation that is not read-only.
export function changesGit(command: string): boolean {
  let changes = false
  eachSimple(parse(String(command ?? "")), {}, (r) => {
    if (!changes && r && !r.unresolved && r.program === "git" && gitReason(r.args)) changes = true
  })
  return changes
}

export function withinDir(candidate: string, base: string) {
  const c = path.resolve(String(candidate || ""))
  const b = path.resolve(String(base || ""))
  if (c === b) return true
  // A filesystem root already ends in a separator.
  if (b === path.parse(b).root) return c.startsWith(b)
  return c.startsWith(b + path.sep)
}

export function nowIso() {
  return new Date().toISOString()
}

export function slugify(input: string) {
  const trim = (v: string) => v.replace(/^-+|-+$/g, "")
  // Trim again after truncation so a cut never leaves a trailing dash.
  const s = trim(trim(String(input || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")).slice(0, 60))
  return s || "design"
}

// A stored run slug: well-formed slugs (incl. subsystem '--') verbatim, else slugified.
export const SLUG_RE = /^[a-z0-9]+(?:-+[a-z0-9]+)*$/
export function normalizeSlug(input: any) {
  const v = String(input ?? "").trim()
  return SLUG_RE.test(v) ? v : slugify(v)
}

export function budgetsFor(mode?: string) {
  if (mode === "deep") return { mode: "deep", max_rounds: 15, k: 2, m: 2, majors_threshold: 0, max_spec_lines: 4000 }
  if (mode === "standard") return { mode: "standard", max_rounds: 8, k: 2, m: 2, majors_threshold: 0, max_spec_lines: 1500 }
  return { mode: "fast", max_rounds: 3, k: 2, m: 2, majors_threshold: 0, max_spec_lines: 400 }
}

// Named effort presets for a run's budgets.
export function presetBudgets(preset?: string) {
  if (preset === "exhaustive") return { mode: "exhaustive", max_rounds: 40, k: 3, m: 3, majors_threshold: 0, max_spec_lines: 8000 }
  return budgetsFor(preset)
}

// The run slug of a root's subsystem.
export function childSlug(root: any, sub: any) {
  return sub.slug || `${root.slug}--${slugify(String(sub.name))}`
}

// A state transition the phase machine does not allow.
export function assertPhase(state: any, allowed: string[]) {
  if (!allowed.includes(state.phase)) {
    throw new Error(`Illegal transition: phase is '${state.phase}', expected one of [${allowed.join(", ")}].`)
  }
}

// Counters that measure the current attempt; a reopened run starts fresh.
export function resetProgressCounters(state: any) {
  state.stall_count = 0
  state.dispatch_error_count = 0
  state.gate_stall_streak = 0
}

export function nextRevision(rev: string) {
  const m = /^v(\d+)$/.exec(rev || "")
  return m ? `v${Number(m[1]) + 1}` : "v1"
}

export function evidenceClassOk(finding: any) {
  return !!finding && STRONG_EVIDENCE.has(finding?.evidence?.class)
}

export function isBindingEvidence(finding: any) {
  return evidenceClassOk(finding) && finding?.evidence?.verification === "verified"
}

export function isSupportedEvidence(finding: any) {
  return evidenceClassOk(finding) && finding?.evidence?.verification === "supported"
}


// A blocker/major that waits on the user's ruling: escalated, and held on the board until decided.
export function awaitsUser(f: any) {
  if (f?.status !== "needs_adjudication" || !GATE_SEVERITIES.has(f.severity)) return false
  return f.contested === true || f.action === "needs_adjudication" || f.verification === "disputed"
}

export function adjudicationWhy(f: any) {
  const gates = f?.contested ? "; it gates until you decide" : ""
  if (f?.action === "needs_adjudication") return `the Falsifier asks for your ruling${f.disposition ? ` (the Architect answered ${f.disposition})` : ""}${gates}`
  if (f?.contested && (f.disposition === "accept_risk" || f.disposition === "wont_fix")) return `the Architect proposes ${f.disposition} on a verified ${f.severity}${gates}`
  if (f?.contested) return `rebutted without verified evidence${gates}`
  if (f?.verification === "disputed") return "its evidence is disputed"
  return "rebutted without verified evidence"
}

// A trailing status print such as `; echo "exit=$?"`. It replaces the exit code with echo's 0, but
// it also reports the real one, which the plugin reads back instead of discarding the record.
// The printed word may mix quoted and unquoted pieces: `"exit=$?"`, `'exit:'$?`, `exit=$?`.
const EXIT_TRAILER = /(?:;|&&|\|\|)\s*echo\s+((?:"[^"]*"|'[^']*'|[^"'&|\s;])+)\s*$/

// A trailing status print and where it starts in the command, when it prints exactly one `$?`.
function trailerMatch(command: string): { trailer: string; index: number } | null {
  const m = EXIT_TRAILER.exec(String(command ?? ""))
  if (!m) return null
  const trailer = m[1].replace(/"([^"]*)"|'([^']*)'/g, (_piece, double, single) => double ?? single)
  return (trailer.match(/\$\?/g) || []).length === 1 ? { trailer, index: m.index } : null
}

// The text a command's trailing status print would show, when it prints exactly one `$?`.
export function exitTrailer(command: string): string | null {
  return trailerMatch(command)?.trailer ?? null
}

// The exit status a trailing status print reported: its output's last line must be exactly that print.
export function recoverExit(command: string, output: string): number | null {
  const trailer = exitTrailer(command)
  if (trailer == null) return null
  const last = String(output ?? "").trimEnd().split("\n").pop() ?? ""
  const literal = trailer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\\$\\?", "(-?\\d+)")
  const m = new RegExp(`^\\s*${literal}\\s*$`).exec(last)
  return m ? Number(m[1]) : null
}

// Test-runner failure summaries that an exit 0 contradicts (Go, cargo, jest/vitest, pytest): a
// `FAIL`/`FAILED` a runner prints at the start of a line, followed by a colon, a tab, two spaces,
// the end of the line, or pytest's `FAILED <path> - <reason>` summary shape. Prose that happens to
// start with "FAILED requests are …" is not one.
const FAILURE_TEXT =
  /\[FAIL\]|SOME CHECKS FAILED|(?:^|\n)\s*FAIL(?:ED)?(?=\s*(?::|\n|$)|\s{2,}|\t)|(?:^|\n)\s*--- FAIL:|(?:^|\n)FAILED \S+ - |\btest result: FAILED\b|\bTests?:\s+[1-9]\d* failed\b|\bTest Files\s+[1-9]\d* failed\b|(?:^|\n)\s*=+\s+[1-9]\d* failed\b/
// Programs whose exit status makes no claim. A pipeline stage running one of these is an inspection
// (its output is the evidence), so `rg pattern design.md | head` is fine. Any other program piped
// into something else (a test runner, a script, a build, `diff`) has the status that matters hidden.
// Git is one only when its invocation is not itself a check (`git diff --exit-code` is).
const INSPECTION = new Set([
  "cat", "ls", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk", "cut", "sort", "uniq", "wc", "tr", "nl",
  "jq", "yq", "column", "tree", "file", "stat", "pwd", "which", "type", "echo", "printf", "basename", "dirname", "realpath", "readlink",
  "find", "date", "id", "uname", "whoami", "hostname", "du", "df", "printenv", "seq", "git",
])
const GIT_CHECKS = new Set(["grep", "fsck", "verify-commit", "verify-tag", "apply", "check-ignore", "merge-base", "cat-file"])

// Whether a git invocation's exit status is a claim: a search, a comparison asked to fail, a verification.
function gitIsCheck(words: string[]): boolean {
  const { sub, rest } = gitSubcommand(words)
  return GIT_CHECKS.has(sub) || rest.some((w) => ["--exit-code", "--quiet", "--is-ancestor"].includes(w))
}

// Whether a pipeline stage's exit status is a claim.
function isCheck(s: Simple): boolean {
  const r = programOf(s, {})
  if (!r || r.unresolved) return false
  return r.program === "git" ? gitIsCheck(r.args.map((w) => w.text)) : !INSPECTION.has(r.program)
}

const liveStages = (pipeline: Pipeline) => pipeline.stages.filter((s) => s.words.length || s.group)

// Whether a command pipes a stage whose exit status is a claim into another command, in the line
// itself or in a script it runs. The last stage's status is the pipeline's, so it is the one recorded.
export function pipesACheck(command: string): boolean {
  let piped = false
  eachPipeline(parse(String(command ?? "")), (stages) => {
    if (!piped) piped = stages.slice(0, -1).some(isCheck)
  })
  return piped
}

// Whether a list of commands ends in a check.
function endsInCheck(list: List): boolean {
  const stages = list.items.at(-1) ? liveStages(list.items.at(-1)!.pipeline) : []
  return stages.length > 0 && isCheck(stages[stages.length - 1])
}

// Whether a command runs a check inside a command substitution or backticks, where its exit status
// belongs to whatever uses it, never to the command. A substitution that is itself the value of an
// assignment keeps its status (`out=$(cmd)` leaves it in `$?`), so that is not one.
export function substitutesCheck(command: string): boolean {
  let found = false
  eachSimple(parse(String(command ?? "")), {}, (r, _stages, s) => {
    if (found) return
    const words = r ? s.words : []
    if (words.some((w) => w.nested.some(endsInCheck))) found = true
  })
  return found
}

const MASKS = "the command masks the real exit status; run the check on its own so its exit code is what gets recorded"

// The status a list of commands leaves is its last pipeline's, so a list ending in a command with no
// status of its own replaces the status of what precedes it: `|| true`, `; :`, `exit 0`, or an echo or
// printf joined by anything but `&&` (there a failure still surfaces: the echo never runs). `true`
// and `:` count under every join, as the earlier rules held. A list of one command masks nothing.
function maskInList(items: Item[]): string | null {
  if (items.length < 2) return null
  const last = items[items.length - 1]
  const stages = liveStages(last.pipeline)
  if (stages.length !== 1 || stages[0].group) return null
  const r = programOf(stages[0], {})
  if (!r || r.unresolved) return null
  const masks =
    r.program === "true" || r.program === ":" || (r.program === "exit" && (r.args[0]?.text ?? "") === "0") || ((r.program === "echo" || r.program === "printf") && last.op !== "&&")
  return masks ? MASKS : null
}

// Why a command's recorded exit status would not be its check's own, or null. Read on every list of
// the line, a script it runs included.
export function maskReason(command: string): string | null {
  let reason: string | null = null
  eachList(parse(String(command ?? "")), (items) => {
    if (!reason) reason = maskInList(items)
  })
  return reason
}

// Whether what stands before a trailing status print is one check, so that the print reports that
// check's own status: a single command, or an `&&` chain that ends in it (an earlier failure is then
// what `$?` holds). A `;`, `||` or a pipe before the print would have its last stage's status printed.
function printsOwnStatus(body: string): boolean {
  const items = parse(body).items
  if (!items.length || items.some((item) => item.op && item.op !== "&&")) return false
  return liveStages(items[items.length - 1].pipeline).length === 1
}

// A recorded artifact that contradicts itself: an exit 0 with a failure in the output, or a
// command that masks the exit status. This is the E-060 class of audit finding.
// A status trailer that reports the code it masks is recovered, not refused.
export function evidenceProblem(rec: any): string | null {
  const output = String(rec?.output_preview ?? rec?.output ?? "")
  const command = String(rec?.command ?? "")
  const trailer = trailerMatch(command)
  // The stored reason stands, except for a status trailer recorded before the plugin read trailers back.
  if (rec?.suspect && !trailer) return rec.suspect
  // A pipe hides the exit status of every stage but the last; that matters when such a stage is a
  // check. A trailing `$?` print reports that last stage, so it recovers nothing there.
  const piped = pipesACheck(command)
  if (piped && rec?.exit_code === 0) {
    return "the command pipes a check's output through another command, so the recorded exit status is that stage's, not the check's (a trailing status print reports that same last stage); run the check on its own"
  }
  if (!piped && rec?.exit_code === 0 && substitutesCheck(command)) {
    return "a check runs inside a command substitution, so its exit status is not the command's own; run the check on its own"
  }
  // What stands before the print is what it reports the status of.
  const body = trailer ? command.slice(0, trailer.index) : command
  // The print recovers a status only when it is a check's own: one command, or an `&&` chain that
  // ends in it. After a `;` or an `||` it reports whatever ran last (`false; true; echo "exit=$?"`).
  const recoverable = trailer ? printsOwnStatus(body) : rec?.exit_code_recovered === true
  const recovered = piped || !recoverable ? null : rec?.exit_code_recovered === true ? rec.exit_code : recoverExit(command, output)
  // The output contradicts the exit code: the more specific diagnosis, so it is reported first.
  const exit = recovered ?? rec?.exit_code
  if (exit === 0 && FAILURE_TEXT.test(output)) {
    return "the command exited 0 but its output reports a failure; the exit status is masked"
  }
  if (recovered == null) return maskReason(body)
  return null
}

// Why a claim lacks a recorded strong artifact (null when backed or not required).
// A cited artifact that is internally contradictory is not usable even when its class is
// strong. A finding may not cite an artifact recorded by the party whose work it attacks:
// that is self-attestation, not independent review (the audit's C-04 class).
export function unbackedReason(state: any, ev: any, opts?: { independentOf?: string; round?: number }): string | null {
  const aid = ev?.artifact_id
  const rec = aid ? (state?.evidence || []).find((e: any) => e.id === aid) : null
  if (rec) {
    const problem = evidenceProblem(rec)
    if (problem) return `${aid}: ${problem}`
    // Independence and freshness matter only for the strong classes that can bind.
    if (STRONG_EVIDENCE.has(ev?.class)) {
      const recorder = rec.recorded_by
      if (opts?.independentOf && recorder && recorder !== opts.independentOf && recorder !== "referee") {
        return `${aid} was recorded by the ${recorder}, not independently by the ${opts.independentOf}`
      }
      if (opts?.round != null && Number.isFinite(rec.round) && rec.round < opts.round) {
        return `${aid} was recorded in round ${rec.round}; a binding finding needs evidence recorded this round (${opts.round})`
      }
    }
  }
  if (ev?.class !== "executable" && ev?.class !== "model_checked") return null
  if (!rec) return `no recorded evidence artifact${aid ? ` for ${aid}` : ""}`
  if (!STRONG_EVIDENCE.has(rec.class)) return `${aid} is a ${rec.class || "unclassified"} record, not executable/model-checked evidence`
  // An executable or model-checked claim must cite a command the plugin captured. An authoritative
  // record is typed in by its recorder, so letting one back such a claim would defeat the capture rule.
  if (rec.class === "authoritative") return `${aid} is an authoritative record (typed in, not a captured command); an executable or model_checked claim needs a record the plugin captured`
  // A command whose exit status the host did not report proved nothing either way.
  if (rec.captured === true && rec.exit_code == null) return `${aid}: the command's exit status was not captured`
  return null
}

// --- scale model (decomposition, children, traceability, domains) ----------

// Which coverage dimension owns which finding category.
export const DIMENSION_CATEGORIES: Record<string, string[]> = {
  requirements: ["requirement_gap"],
  security: ["security"],
  scale: ["scale"],
  cost: ["cost"],
  operability: ["operability"],
  failure: ["reliability"],
  data: ["data"],
  evolvability: ["evolvability"],
}
export const DOMAIN_CATEGORIES = new Set(Object.values(DIMENSION_CATEGORIES).flat())

export function categoryInScope(state: any, category: string) {
  if (!state?.domains || state.domains.length === 0) return true
  if (!DOMAIN_CATEGORIES.has(category)) return true
  return state.domains.some((d: string) => (DIMENSION_CATEGORIES[d] || []).includes(category))
}

export function requiredDimensions(state: any) {
  return Array.isArray(state?.domains) && state.domains.length ? state.domains : REQUIRED_DIMENSIONS
}

export function coverageGaps(state: any) {
  const required = requiredDimensions(state)
  const examined = new Set(state?.coverage?.examined || [])
  return required.filter((d: string) => !examined.has(d))
}

// Recompute the coverage matrix against the run's (possibly changed) domains.
export function refreshCoverage(state: any) {
  state.coverage = state.coverage || {}
  state.coverage.examined = Array.from(new Set<string>(state.coverage.examined || []))
  state.coverage.required = [...requiredDimensions(state)]
  state.coverage.gaps = coverageGaps(state)
}

// Root acceptance gate over its declared required subsystems.
function childNameOf(child: any) {
  if (child?.name) return child.name
  const slug = String(child?.slug || "")
  const idx = slug.lastIndexOf("--")
  return idx >= 0 ? slug.slice(idx + 2) : slug
}

function listOf(v: any): any[] {
  return Array.isArray(v) ? v : []
}

// contract -> names of the subsystems that provide it.
function providersByContract(subs: any[]) {
  const out = new Map<string, string[]>()
  for (const s of subs) {
    for (const p of listOf(s?.provides)) {
      const key = String(p)
      out.set(key, [...(out.get(key) || []), String(s.name)])
    }
  }
  return out
}

// The subsystems root acceptance actually needs: declared-required plus transitive deps and sole providers.
export function effectiveRequired(state: any): Set<string> {
  const subs = listOf(state?.subsystems)
  const byName = new Map<string, any>()
  for (const s of subs) if (s?.name && !byName.has(s.name)) byName.set(s.name, s)
  const providers = providersByContract(subs)
  const out = new Set<string>()
  const stack: string[] = subs.filter((s: any) => s?.name && s.required !== false).map((s: any) => s.name)
  while (stack.length) {
    const name = stack.pop() as string
    if (out.has(name) || !byName.has(name)) continue
    out.add(name)
    const s = byName.get(name)
    for (const d of listOf(s.depends_on)) stack.push(String(d))
    for (const r of listOf(s.requires)) {
      const ps = providers.get(String(r)) || []
      if (ps.length === 1) stack.push(ps[0])
    }
  }
  return out
}

export function childrenGate(state: any) {
  if (!state?.decompose || state.parent_slug) return "ready"
  const declared = listOf(state.subsystems)
  if (declared.length === 0) return "pending"
  const phaseByName = new Map<string, string>()
  for (const c of listOf(state.children)) phaseByName.set(childNameOf(c), c?.phase)
  const required = [...effectiveRequired(state)]
  if (required.length === 0) return "ready"
  const byName = new Map<string, any>()
  for (const s of declared) if (s?.name && !byName.has(s.name)) byName.set(s.name, s)
  const providers = providersByContract(declared)
  const failed = (name: string) => {
    if (!phaseByName.has(name)) return true
    const phase = phaseByName.get(name) || ""
    return TERMINAL.has(phase) && !isAcceptedTerminal(phase)
  }
  const accepted = (name: string) => isAcceptedTerminal(phaseByName.get(name) || "")
  // A required consumer of a contract with several providers needs any one.
  const anyOf = required.flatMap((n) =>
    listOf(byName.get(n)?.requires)
      .map((r: any) => providers.get(String(r)) || [])
      .filter((ps: string[]) => ps.length > 1),
  )
  if (required.some(failed) || anyOf.some((ps) => ps.every(failed))) return "failed"
  if (required.some((n) => !accepted(n)) || anyOf.some((ps) => !ps.some(accepted))) return "waiting"
  return "ready"
}

// Uncovered must/should system requirements. Applies only to a decomposed root.
export function traceabilityGaps(state: any) {
  if (!state?.decompose || state.parent_slug) return []
  if (!Array.isArray(state.subsystems) || state.subsystems.length === 0) return []
  const items = (state.requirements?.items || []).filter((r: any) => r.priority === "must" || r.priority === "should")
  const covered = new Set<string>()
  for (const t of state.traceability || []) {
    if (Array.isArray(t.subsystem_reqs) && t.subsystem_reqs.length) covered.add(t.system_req)
  }
  return items.map((r: any) => r.id).filter((id: string) => !covered.has(id))
}

// Cross-run interface gate: a root cannot accept while a declared interface is unsatisfiable or out of order.
export function interfaceGapDetails(state: any): Array<{ gap: string; settled: boolean }> {
  if (!state?.decompose || state.parent_slug) return []
  const subs = listOf(state.subsystems)
  if (subs.length === 0) return []
  const phaseByName = new Map<string, string>()
  for (const c of listOf(state.children)) phaseByName.set(childNameOf(c), c.phase)
  const byName = new Map<string, any>()
  for (const s of subs) if (s?.name) byName.set(s.name, s)
  const providedBy = providersByContract(subs)
  const accepts = (name: string) => isAcceptedTerminal(phaseByName.get(name) || "")
  const dead = (name: string) => {
    const phase = phaseByName.get(name)
    return !phase || (TERMINAL.has(phase) && !isAcceptedTerminal(phase))
  }
  const gaps: Array<{ gap: string; settled: boolean }> = []
  // 1. Every requires must be provided by some declared subsystem.
  for (const s of subs) {
    for (const r of listOf(s.requires)) {
      if (!providedBy.has(String(r))) gaps.push({ gap: `${s.name} requires '${r}' which no subsystem provides`, settled: true })
    }
  }
  // 2. Every declared interface endpoint must actually declare the contract.
  for (const i of listOf(state.interfaces)) {
    const from = byName.get(i?.from)
    const to = byName.get(i?.to)
    if (!from || !to) {
      gaps.push({ gap: `interface ${i?.from} -> ${i?.to} names an unknown subsystem`, settled: true })
      continue
    }
    if (i?.contract && !listOf(from.provides).map(String).includes(String(i.contract))) {
      gaps.push({ gap: `${i.from} does not provide interface contract '${i.contract}'`, settled: true })
    }
    if (i?.contract && !listOf(to.requires).map(String).includes(String(i.contract))) {
      gaps.push({ gap: `${i.to} does not require interface contract '${i.contract}'`, settled: true })
    }
  }
  // 3. An accepted consumer needs an accepted provider of every contract it requires.
  for (const s of subs) {
    if (!accepts(s.name)) continue
    for (const r of listOf(s.requires)) {
      const providers = providedBy.get(String(r)) || []
      if (providers.length && !providers.some(accepts)) {
        gaps.push({
          gap: `${s.name} is accepted but no provider of '${r}' (${providers.join(", ")}) is accepted`,
          settled: providers.every(dead),
        })
      }
    }
  }
  return gaps
}

export function interfaceGaps(state: any): string[] {
  return interfaceGapDetails(state).map((g) => g.gap)
}

// Pure structural validation of a decomposition manifest.
export function manifestProblems(manifest: any, systemReqs: string[], allReqs: string[] = systemReqs) {
  const problems: string[] = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return ["manifest is not an object"]
  const version = Number(manifest.version)
  if (!Number.isInteger(version) || version < 1) problems.push("manifest.version must be a positive integer")
  if (manifest.max_parallel != null && !(Number.isInteger(Number(manifest.max_parallel)) && Number(manifest.max_parallel) > 0)) {
    problems.push("manifest.max_parallel must be a positive integer")
  }
  // Validate shape defensively: a malformed manifest must report problems, not throw.
  const asArray = (v: any, label: string): any[] => {
    if (v == null) return []
    if (!Array.isArray(v)) {
      problems.push(`${label} must be an array`)
      return []
    }
    return v
  }
  const subs: any[] = asArray(manifest.subsystems, "subsystems")
  if (subs.length === 0) problems.push("no subsystems")
  const knownReqs = new Set<string>(systemReqs)
  const ledgerReqs = new Set<string>(allReqs)
  const names = new Set<string>()
  const namespaces = new Set<string>()
  // Two names that slugify alike would share one child run directory.
  const slugOwner = new Map<string, string>()
  const subReqIds = new Set<string>()
  for (const s of subs) {
    if (!s?.name || !String(s.name).trim()) problems.push("a subsystem has no name")
    else if (names.has(s.name)) problems.push(`duplicate subsystem name '${s.name}'`)
    else {
      const slug = slugify(String(s.name))
      const owner = slugOwner.get(slug)
      if (owner !== undefined) problems.push(`subsystem names '${owner}' and '${s.name}' map to the same run slug '${slug}'`)
      else slugOwner.set(slug, String(s.name))
    }
    if (s?.name) names.add(s.name)
    if (!s?.namespace || !/^[A-Z][A-Z0-9]*$/.test(String(s.namespace))) problems.push(`subsystem '${s?.name}' namespace must be an uppercase token: a capital letter, then capitals or digits (AUTH, DB2)${s?.namespace ? `, not '${s.namespace}'` : ""}`)
    else if (namespaces.has(s.namespace)) problems.push(`duplicate namespace '${s.namespace}'`)
    if (s?.namespace) namespaces.add(s.namespace)
    if (s?.mode != null && !PRESETS.includes(String(s.mode))) problems.push(`subsystem '${s?.name}' has unknown mode '${s.mode}' (${PRESETS.join("|")})`)
    const dims = new Set<string>(REQUIRED_DIMENSIONS)
    for (const d of asArray(s?.domains, `subsystem '${s?.name}' domains`)) {
      if (!dims.has(String(d))) problems.push(`subsystem '${s?.name}' has unknown domain '${d}' (${REQUIRED_DIMENSIONS.join("|")})`)
    }
    const ownIds = new Set<string>()
    for (const r of asArray(s?.requirements, `subsystem '${s?.name}' requirements`)) {
      const rid = String(r?.id || "")
      if (!rid.startsWith(`${s?.namespace}-R-`)) problems.push(`requirement id '${r?.id}' must start with '${s?.namespace}-R-'`)
      if (rid && ownIds.has(rid)) problems.push(`subsystem '${s?.name}' has duplicate requirement id '${rid}'`)
      if (rid) {
        ownIds.add(rid)
        subReqIds.add(rid)
      }
      if (r?.priority != null && !PRIORITIES.has(String(r.priority))) problems.push(`requirement '${r?.id}' has unknown priority '${r.priority}' (must|should|could|wont)`)
      for (const sr of asArray(r?.system_reqs, `requirement '${r?.id}' system_reqs`)) {
        if (!knownReqs.has(String(sr))) {
          if (ledgerReqs.has(String(sr)))
            problems.push(`requirement '${r?.id}' references '${sr}', which is a could/wont requirement; system_reqs may cite only must/should system requirements`)
          else problems.push(`requirement '${r?.id}' references unknown system requirement '${sr}'`)
        }
      }
    }
    for (const dep of asArray(s?.depends_on, `subsystem '${s?.name}' depends_on`)) {
      if (!subs.some((x: any) => x?.name === dep)) problems.push(`subsystem '${s?.name}' depends_on unknown '${dep}'`)
    }
  }
  const byName = new Map<string, any>()
  for (const s of subs) if (s?.name && !byName.has(s.name)) byName.set(s.name, s)
  const visiting = new Set<string>()
  const done = new Set<string>()
  // Shape errors were already reported above; the cycle walk reads silently.
  const visit = (name: string): boolean => {
    if (done.has(name)) return true
    if (visiting.has(name)) return false
    visiting.add(name)
    for (const dep of listOf(byName.get(name)?.depends_on)) if (!visit(dep)) return false
    visiting.delete(name)
    done.add(name)
    return true
  }
  for (const s of subs) {
    if (s?.name && !visit(s.name)) {
      problems.push("depends_on contains a cycle")
      break
    }
  }
  const interfaces = asArray(manifest.interfaces, "interfaces")
  for (const i of interfaces) {
    if (!names.has(i?.from)) problems.push(`interface from unknown '${i?.from}'`)
    if (!names.has(i?.to)) problems.push(`interface to unknown '${i?.to}'`)
    if (i?.contract && byName.has(i?.from) && !listOf(byName.get(i.from).provides).map(String).includes(String(i.contract))) {
      problems.push(`interface ${i.from} -> ${i?.to}: '${i.from}' does not provide contract '${i.contract}'`)
    }
    if (i?.contract && byName.has(i?.to) && !listOf(byName.get(i.to).requires).map(String).includes(String(i.contract))) {
      problems.push(`interface ${i?.from} -> ${i.to}: '${i.to}' does not require contract '${i.contract}'`)
    }
  }
  // Every requires entry must be provided by a subsystem and declared by an interface.
  const provided = new Set<string>()
  for (const s of subs) for (const p of asArray(s?.provides, `subsystem '${s?.name}' provides`)) provided.add(String(p))
  for (const s of subs) {
    for (const r of asArray(s?.requires, `subsystem '${s?.name}' requires`)) {
      if (!r) continue
      if (!provided.has(String(r))) problems.push(`subsystem '${s?.name}' requires '${r}' which no subsystem provides`)
      else if (!interfaces.some((i: any) => i?.to === s?.name && String(i?.contract) === String(r))) {
        problems.push(`subsystem '${s?.name}' requires '${r}' but no interfaces entry declares it (add {"from": <provider>, "to": "${s?.name}", "contract": "${r}"})`)
      }
    }
  }
  const covered = new Set<string>()
  for (const t of asArray(manifest.traceability, "traceability")) {
    if (t?.system_req != null && !ledgerReqs.has(String(t.system_req))) problems.push(`traceability references unknown system requirement '${t.system_req}'`)
    const subReqs = listOf(t?.subsystem_reqs)
    for (const id of subReqs) {
      if (!subReqIds.has(String(id))) problems.push(`traceability for '${t?.system_req}' references unknown subsystem requirement '${id}'`)
    }
    if (subReqs.some((id: any) => subReqIds.has(String(id)))) covered.add(t.system_req)
  }
  for (const id of systemReqs) if (!covered.has(id)) problems.push(`system requirement '${id}' is not covered by traceability`)
  return problems
}

// Whether a finding's subsystem_ref names this subsystem (name, namespace, or slug).
export function subsystemMatches(sub: any, ref: any) {
  const r = String(ref ?? "").trim()
  if (!r || !sub) return false
  return r === sub.name || r === sub.namespace || r === sub.slug || slugify(r) === slugify(String(sub.name || ""))
}

// Gating root findings that target a subsystem, read from classified open findings.
export function subsystemBlocks(state: any) {
  return (state?.open_findings || [])
    .filter((f: any) => isGating(f) && f.subsystem_ref)
    .map((f: any) => ({ name: f.subsystem_ref, finding_id: f.id }))
}

export function newState(slug: string, system: string, sessionID: string | undefined, mode?: string): any {
  return {
    schema_version: SCHEMA_VERSION,
    run_id: `${slug}-${Date.now()}`,
    slug,
    system,
    session_id: sessionID || null,
    phase: "eliciting",
    round: 0,
    design_revision: "v0",
    spec_lines: 0,
    paused: false,
    dispatch_error_count: 0,
    budgets: presetBudgets(mode),
    requirements: { version: 1, frozen: false, items: [] as any[] },
    decisions: [] as any[],
    evidence: [] as any[],
    open_findings: [] as any[],
    verdicts: {} as Record<string, any>,
    responses: {} as Record<string, any>,
    history: [] as any[],
    coverage: { required: [...REQUIRED_DIMENSIONS], examined: [] as string[], gaps: [...REQUIRED_DIMENSIONS] },
    residual: [] as string[],
    escalation: null as any,
    escalations: [] as any[],
    // Accepted risks of every round (open_findings holds only the latest round's).
    risks: [] as any[],
    // finding id -> { decision, round }: a user adjudication for that round only.
    adjudications: {} as Record<string, any>,
    rounds_without_new_gate: 0,
    gate_stall_streak: 0,
    stall_count: 0,
    dispatch: null as any,
    sessions: {} as Record<string, string>,
    managed_sessions: [] as string[],
    // Scale model (all optional; defaults preserve plain runs):
    decompose: false,
    parent_slug: null,
    subsystems: [] as any[],
    namespace: null,
    traceability: [] as any[],
    interfaces: [] as any[],
    interface_blocked: false,
    interface_gaps: [] as string[],
    domains: [] as string[],
    watchdog_ms: null as number | null,
    waiting_on: [] as string[],
    children: [] as any[],
    effort: slug,
    acceptance_blocked_by_parent: null,
    parent_blocks: [] as string[],
    parent_block_findings: [] as any[],
    parent_block_round: null as number | null,
    parent_reject_count: 0,
    traceability_blocked: false,
    decomposition_version: null,
    decomposition_mode: "confirm",
    decomposition_ready: false,
    decomposition_error: null,
    decomposition_digest: null as string | null,
    decomposition_drift: false,
    // Integration rounds get their own budget and convergence evidence from here.
    integration_base_round: null as number | null,
    max_parallel: null,
    // Per-run configuration (chosen at design_start):
    preset: null,
    models: {} as Record<string, string>,
    shellPolicy: null,
    allowAccepted: true,
    notes: "",
    escalation_notified: false,
    spec_over_notified: false,
    paused_reason: null,
    stopped_from: null,
    stop_reason: null,
    // A pending verification pass: { target phase, fixed finding ids, round of the fixes }.
    verify: null as any,
    created_at: nowIso(),
    updated_at: nowIso(),
  }
}

export function nextId(state: any, prefix: string, collection: any[]) {
  let n = collection.length + 1
  const ids = new Set(collection.map((x: any) => x.id))
  while (ids.has(`${prefix}${String(n).padStart(3, "0")}`)) n += 1
  return `${prefix}${String(n).padStart(3, "0")}`
}

// Escalations are a set keyed by requirement_id; state.escalation mirrors the primary pending one.
function syncEscalationMirror(state: any) {
  const escs: any[] = state.escalations || []
  state.escalation = escs.find(isPendingEscalation) || escs[0] || null
}

export function addEscalation(state: any, e: any) {
  if (!e?.requirement_id) return
  state.escalations = state.escalations || []
  const existing = state.escalations.find((x: any) => x.requirement_id === e.requirement_id)
  if (existing) {
    // Only a material change re-arms the notification.
    const changed = existing.reason !== e.reason || (!!e.status && existing.status !== e.status)
    Object.assign(existing, e)
    if (changed && existing.status === "acknowledged") existing.status = PENDING_ESCALATION
    existing.notified = changed ? false : existing.notified === true
  } else {
    state.escalations.push({ status: PENDING_ESCALATION, notified: false, ...e })
  }
  syncEscalationMirror(state)
}

export function removeEscalation(state: any, requirementId: string) {
  state.escalations = (state.escalations || []).filter((x: any) => x.requirement_id !== requirementId)
  syncEscalationMirror(state)
}

// A non-finding escalation the user acknowledged: on record, no longer pending.
export function acknowledgeEscalation(state: any, requirementId: string) {
  const e = (state.escalations || []).find((x: any) => x.requirement_id === requirementId)
  if (!e) return false
  e.status = "acknowledged"
  e.notified = true
  syncEscalationMirror(state)
  return true
}

// Finding-linked escalations are tagged by kind (older states: an `F-` id).
export function isFindingEscalation(e: any) {
  return e?.kind === "finding" || /^F-/.test(String(e?.requirement_id ?? ""))
}

// Withdraw a finding-linked escalation whose finding is gone or renumbered (stale).
export function withdrawStaleEscalations(state: any) {
  const byId = new Map<string, any>((state.open_findings || []).map((f: any) => [f.id, f]))
  for (const e of [...(state.escalations || [])]) {
    if (!isFindingEscalation(e)) continue
    const f = byId.get(e.requirement_id)
    const otherRound = f && e.round != null && f.round != null && e.round !== f.round
    if (!f || otherRound || f.status === "resolved" || f.status === "accepted_risk") removeEscalation(state, e.requirement_id)
  }
}

export function upsertDecisions(state: any, items: any[]) {
  for (const d of items || []) {
    if (!d || !d.decision) continue
    // Assign the id first so supersede links are never written with a missing id.
    if (!d.id) d.id = nextId(state, "D-", state.decisions)
    const existing = state.decisions.find((x: any) => x.id === d.id)
    if (d.supersedes && d.supersedes !== d.id) {
      const prev = state.decisions.find((x: any) => x.id === d.supersedes)
      // A (replacement, target) link counts once, so re-recording is idempotent.
      const linked = new Set<string>([...(prev?.superseders || []), ...(prev?.superseded_by ? [prev.superseded_by] : [])])
      if (prev && !linked.has(d.id)) {
        prev.superseders = [...(prev.superseders || []), d.id]
        prev.supersede_count = (prev.supersede_count || 0) + 1
        prev.status = "superseded"
        prev.superseded_by = d.id
        if (prev.supersede_count > 2) {
          addEscalation(state, { requirement_id: prev.id, kind: "decision", reason: `decision ${prev.id} superseded ${prev.supersede_count} times` })
        }
      }
    }
    // An amendment updates only the fields it names.
    const fields: any = {}
    for (const [key, value] of Object.entries(d)) if (value !== undefined && !(key === "supersedes" && value === d.id)) fields[key] = value
    if (existing) Object.assign(existing, fields)
    else
      state.decisions.push({
        id: d.id,
        decision: d.decision,
        rationale: d.rationale || "",
        alternatives: d.alternatives || [],
        status: d.status || "accepted",
        ...(fields.supersedes ? { supersedes: fields.supersedes } : {}),
        supersede_count: 0,
        round: state.round,
        at: nowIso(),
      })
  }
}

export function digest(text: string) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16)
}

// A finding's action is its declared intent; supersedes happen only via the decision ledger.
export const FINDING_ACTIONS = new Set(["open", "needs_adjudication"])

// Downgrade executable/model_checked claims with no strong recorded artifact to hypotheses.
export function downgradeUnbackedEvidence(state: any, verdict: any) {
  for (const f of verdict?.findings || []) {
    // Findings are the Falsifier's; the Architect cannot supply their gate evidence, and
    // an artifact from an earlier revision cannot bind the current one.
    const why = unbackedReason(state, f?.evidence, { independentOf: "falsifier", round: state.round })
    if (!why) continue
    f.evidence.verification = "hypothesis"
    f.evidence.note = `downgraded: ${why}`
  }
  return verdict
}

// The next unused F-### id across every round (new findings never reuse an old id).
export function nextFindingId(state: any) {
  let max = 0
  const all = [...Object.values(state?.verdicts || {}).flatMap((v: any) => v?.findings || []), ...(state?.open_findings || [])]
  for (const f of all) {
    const m = /^F-(\d+)$/.exec(String(f?.id || ""))
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `F-${String(max + 1).padStart(3, "0")}`
}

// Requirement ids a finding may cite: the run's ledger, its subsystems' ledgers, and any the caller
// supplies (a subsystem's parent ledger, which lives in another run's state).
export function citedRequirementIds(state: any, extra: string[] = []): Set<string> {
  const ids = new Set<string>()
  for (const r of state?.requirements?.items || []) if (r?.id) ids.add(String(r.id))
  for (const s of state?.subsystems || []) for (const r of s?.requirements || []) if (r?.id) ids.add(String(r.id))
  for (const id of extra || []) ids.add(String(id))
  return ids
}

// The run's constraints document, and how it gives a constraint or assumption an id. These two
// strings are what the agents are told (the protocol, design_start, design_status, a refusal), so
// the rule they read is the rule enforced below.
export const CONSTRAINTS_FILE = "02-constraints-assumptions.md"
export const CONSTRAINT_FORMAT =
  "An id is one to eight capital letters, a dash and a number (C-001, A-12, NFR-3). The document defines an id by starting a line with it, " +
  "as a list item, a heading or a table row, bold or not: `- C-001: no external calls on the request path`, `### A-002 One region`, `| C-003 | … |`."

// An id-shaped token, wherever it stands.
const CONSTRAINT_ID = /\b[A-Z]{1,8}-\d+\b/g
// An id that starts a line, after quote, list, heading or table markup and an opening emphasis mark.
const CONSTRAINT_DEFINITION = /^[ \t>]*(?:[-*+][ \t]+|\d+[.)][ \t]+|#{1,6}[ \t]+|\|[ \t]*)?(?:\*\*|__|`|\[)?([A-Z]{1,8}-\d+)\b/gm

// The ids a constraints document defines, in the order it defines them. An id merely mentioned in a
// sentence (`UTF-8`, `SHA-256`, a requirement's `R-004`) is not one: read as definitions, such
// tokens switched the citation check on for a document written in prose, and every paraphrased
// constraint_ref was then refused.
export function constraintIds(constraints: string | null | undefined): string[] {
  const ids = new Set<string>()
  for (const m of String(constraints ?? "").matchAll(CONSTRAINT_DEFINITION)) ids.add(m[1])
  return [...ids]
}

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase()

// Why a `constraint_ref` does not resolve against the run's constraints document, or null. There is
// nothing to check against when the document defines no ids; a reference is then taken as given.
// Otherwise every id the reference names must stand in the document (`C-1` is not `C-10`), and a
// reference that names none must quote it, give or take case and line breaks.
export function constraintProblem(constraints: string | null | undefined, ref: string): string | null {
  const defined = constraintIds(constraints)
  if (!constraints || !defined.length) return null
  const known = new Set(constraints.match(CONSTRAINT_ID) ?? [])
  const cited = String(ref ?? "").match(CONSTRAINT_ID)
  const offer = `It defines ${defined.slice(0, 40).join(", ")}: cite one of those in constraint_ref, or cite a requirement with requirement_ids`
  if (cited) {
    const missing = cited.filter((id) => !known.has(id))
    return missing.length ? `${CONSTRAINTS_FILE} does not define ${missing.map((id) => `'${id}'`).join(", ")}. ${offer}` : null
  }
  if (squeeze(constraints).includes(squeeze(String(ref ?? "")))) return null
  return `it names no constraint id and is not a quote from ${CONSTRAINTS_FILE}. ${offer}`
}

export function citesConstraint(constraints: string | null | undefined, ref: string): boolean {
  return constraintProblem(constraints, ref) === null
}

// What the plugin made of a verdict's findings where that is not what was submitted: evidence
// downgraded to a hypothesis, a finding rejected as noise, one that is only advisory on this run.
// The Falsifier is told with the acceptance. The reason was already computed and stored with the
// verdict, where the agent that could learn from it never read it.
export function verdictNotes(state: any, verdict: any): Array<{ id: string; status: string; note: string }> {
  const notes: Array<{ id: string; status: string; note: string }> = []
  for (const f of verdict?.findings || []) {
    const status = (state?.open_findings || []).find((x: any) => x.id === f?.id)?.status
    let note: string | null = null
    if (status === "rejected_noise") {
      note = isCited(f)
        ? "rejected as noise: it has no artifact_ref naming the design file it bears on"
        : "rejected as noise: it cites no requirement (requirement_ids) and no constraint (constraint_ref)"
    } else if (status === "advisory") {
      note = `advisory: category '${f.category}' is outside this run's domains (${(state.domains || []).join(", ")}), so it is visible but does not gate`
    } else if (typeof f?.evidence?.note === "string" && f.evidence.note.startsWith("downgraded:")) {
      note = `${f.evidence.note}. It stands as a hypothesis and does not gate; to make it binding, re-raise it next round under the same id with a check you recorded in that round (design_record_evidence) as evidence.artifact_id`
    }
    if (note) notes.push({ id: String(f.id), status: status || "unknown", note })
  }
  return notes
}

// Structural checks on a submitted verdict (returned so the Falsifier can fix all at once).
// `artifactExists` and `constraints` (the text of the constraints document) come from the plugin,
// which alone sees the filesystem; they check a finding's citations.
export function verdictProblems(
  state: any,
  verdict: any,
  opts: { artifactExists?: (ref: string) => boolean; constraints?: string | null; requirementIds?: string[] } = {},
): string[] {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return ["verdict must be a JSON object"]
  if (!Array.isArray(verdict.findings)) return ["verdict.findings must be an array"]
  const problems: string[] = []
  if (verdict.round != null && Number(verdict.round) !== state.round) {
    problems.push(`verdict.round ${verdict.round} does not match the current round ${state.round}`)
  }
  if (verdict.design_revision != null && String(verdict.design_revision) !== String(state.design_revision)) {
    problems.push(`verdict.design_revision '${verdict.design_revision}' does not match the revision under review '${state.design_revision}'`)
  }
  if (verdict.coverage?.examined != null && !Array.isArray(verdict.coverage.examined)) problems.push("verdict.coverage.examined must be an array")
  // A name that is not a dimension counts for nothing, and coverage gates convergence. It is said
  // now, while the verdict can still be corrected: a round has one verdict, and a misnamed dimension
  // (`reliability` for `failure`) used to cost that round its coverage without a word.
  else {
    for (const raw of verdict.coverage?.examined || []) {
      const name = String(raw)
      if (REQUIRED_DIMENSIONS.includes(name)) continue
      const owner = Object.keys(DIMENSION_CATEGORIES).find((d) => DIMENSION_CATEGORIES[d].includes(name))
      problems.push(
        `verdict.coverage.examined names '${name}', which is not a coverage dimension (${REQUIRED_DIMENSIONS.join("|")})${owner ? `: '${name}' is a finding category, and the dimension that covers it is '${owner}'` : ""}`,
      )
    }
  }
  const resolvedIn = new Map<string, number>()
  for (const h of state?.history || []) for (const id of h.resolved_ids || []) if (!resolvedIn.has(id)) resolvedIn.set(id, h.round)
  // A user ruling not yet scored into history still marks its finding resolved.
  for (const f of state?.open_findings || []) if (f.status === "resolved" && f.round < state.round && !resolvedIn.has(f.id)) resolvedIn.set(f.id, f.round)
  // A citation must name a real requirement: a fabricated id is no citation.
  const citable = citedRequirementIds(state, opts.requirementIds)
  const citableList = [...citable].slice(0, 40).join(", ")
  const seen = new Set<string>()
  verdict.findings.forEach((f: any, i: number) => {
    const label = f?.id ? `finding '${f.id}'` : `finding #${i + 1}`
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      problems.push(`${label} is not an object`)
      return
    }
    const id = typeof f.id === "string" ? f.id.trim() : ""
    if (!id) problems.push(`${label} has no id`)
    else if (seen.has(id)) problems.push(`duplicate finding id '${id}'`)
    else seen.add(id)
    // A re-raise under an id replaces the finding, so it must be at least as strong as what it
    // replaces when that is a finding awaiting the user's ruling: a renewed request
    // (needs_adjudication, or disputed evidence), or verified backing that is its own and fresh. A
    // weaker re-raise would drop the hold, the gate and the escalation.
    const heldSince = (state.open_findings || []).find((x: any) => x.id === id && x.held)?.round
    const renewsRequest = f.action === "needs_adjudication" || f?.evidence?.verification === "disputed"
    const freshlyBacked = isBindingEvidence(f) && !unbackedReason(state, f?.evidence, { independentOf: "falsifier", round: state.round })
    if (heldSince != null && !renewsRequest && !freshlyBacked) {
      problems.push(
        `${label} awaits the user's ruling (held since round ${heldSince}): to re-raise it, cite evidence recorded this round, or leave it out; it stays on the board until the user decides`,
      )
    }
    // An id is the finding's identity: reusing a resolved one would read a new issue as a regression.
    if (resolvedIn.has(id) && !freshEvidenceFor(state, f, state.round)) {
      problems.push(
        `${label} reuses the id of a finding resolved in round ${resolvedIn.get(id)}: number a new finding from ${nextFindingId(state)}; ` +
          `to re-raise the resolved one, cite evidence recorded this round (design_record_evidence) as evidence.artifact_id`,
      )
    }
    if (!SEVERITIES.has(f.severity)) problems.push(`${label} has invalid severity '${f.severity}' (blocker|major|minor)`)
    if (f.category != null && !CATEGORIES.has(f.category)) problems.push(`${label} has unknown category '${f.category}' (${[...CATEGORIES].join("|")})`)
    if (f.action != null && !FINDING_ACTIONS.has(f.action)) {
      problems.push(`${label} has invalid action '${f.action}' (open|needs_adjudication); record a reservation as a minor finding instead`)
    }
    if (f.requirement_ids != null && !Array.isArray(f.requirement_ids)) problems.push(`${label} requirement_ids must be an array of requirement ids`)
    else {
      for (const raw of f.requirement_ids || []) {
        const rid = typeof raw === "string" ? raw.trim() : ""
        if (!rid) problems.push(`${label} has an empty requirement id`)
        else if (!citable.has(rid)) {
          problems.push(
            `${label} cites requirement '${rid}', which is not in the requirement ledger (${citableList || "no requirements yet"}): cite an existing id, or cite a constraint with constraint_ref`,
          )
        }
      }
    }
    if (f.constraint_ref != null && typeof f.constraint_ref !== "string") problems.push(`${label} constraint_ref must be a string`)
    else if (typeof f.constraint_ref === "string" && f.constraint_ref.trim()) {
      const why = constraintProblem(opts.constraints, f.constraint_ref)
      if (why) problems.push(`${label} cites constraint '${f.constraint_ref}': ${why}`)
    }
    // A finding that sends its fix into a subsystem must name one this run declares.
    if (f.subsystem_ref != null && !(state.subsystems || []).some((s: any) => subsystemMatches(s, f.subsystem_ref))) {
      const known = (state.subsystems || []).map((s: any) => s.name).join(", ")
      problems.push(
        `${label} subsystem_ref '${f.subsystem_ref}' names no subsystem of this run${known ? ` (${known})` : " (it is not a decompose root)"}`,
      )
    }
    if (f.artifact_ref != null && typeof f.artifact_ref !== "string") problems.push(`${label} artifact_ref must be a string`)
    // Blank is no citation: whitespace would otherwise pass the existence check and still bind.
    else if (typeof f.artifact_ref === "string" && f.artifact_ref.length > 0 && !f.artifact_ref.trim()) problems.push(`${label} artifact_ref is blank: cite the design file it bears on, e.g. "03-architecture.md#section"`)
    else if (opts.artifactExists && typeof f.artifact_ref === "string" && f.artifact_ref.trim() && !opts.artifactExists(f.artifact_ref)) {
      problems.push(
        `${label} artifact_ref '${f.artifact_ref}' names no existing file in the run directory or the project: cite the design file it bears on, e.g. "03-architecture.md#section"`,
      )
    }
    const ev = f.evidence
    if (ev != null && (typeof ev !== "object" || Array.isArray(ev))) problems.push(`${label} evidence must be an object`)
    else if (ev) {
      if (ev.class != null && !EVIDENCE_CLASSES.has(ev.class)) problems.push(`${label} has unknown evidence.class '${ev.class}' (${[...EVIDENCE_CLASSES].join("|")})`)
      if (ev.verification != null && !VERIFICATIONS.has(ev.verification)) {
        problems.push(`${label} has unknown evidence.verification '${ev.verification}' (${[...VERIFICATIONS].join("|")})`)
      }
    }
  })
  return problems
}

// Structural checks on an Architect response. `artifactExists` checks a claimed artifact_change.
export function responseProblems(state: any, response: any, initial: boolean, opts: { artifactExists?: (ref: string) => boolean } = {}): string[] {
  if (!response || typeof response !== "object" || Array.isArray(response)) return ["response must be a JSON object"]
  const problems: string[] = []
  if (response.responses != null && !Array.isArray(response.responses)) problems.push("response.responses must be an array")
  if (response.decisions != null && !Array.isArray(response.decisions)) problems.push("response.decisions must be an array")
  // A decision the ledger would skip (no text) or half-record (a supersedes that names nothing) is
  // refused: either used to go by without a word, and the Architect took it as recorded.
  const decisionIds = new Set<string>([...(state.decisions || []).map((d: any) => String(d.id)), ...listOf(response.decisions).map((d: any) => String(d?.id ?? "")).filter(Boolean)])
  listOf(response.decisions).forEach((d: any, i: number) => {
    const label = d?.id ? `decision '${d.id}'` : `decisions[${i}]`
    if (!d || typeof d !== "object" || Array.isArray(d) || !String(d.decision ?? "").trim()) {
      problems.push(`${label} has no decision text: every entry needs "decision" (to amend a recorded one, give its id and its text again)`)
    } else if (d.supersedes != null && d.supersedes !== d.id && !decisionIds.has(String(d.supersedes))) {
      problems.push(`${label} supersedes '${d.supersedes}', which names no recorded decision (${[...decisionIds].join(", ") || "none recorded yet"})`)
    }
  })
  const expected = initial ? 0 : state.round
  if (response.round != null && Number(response.round) !== expected) {
    problems.push(`response.round ${response.round} does not match ${initial ? "the initial design (0)" : `the current round ${state.round}`}`)
  }
  // The initial design answers no findings.
  if (initial) return problems
  const open = new Set<string>((state.open_findings || []).map((f: any) => String(f.id)))
  const seen = new Set<string>()
  listOf(response.responses).forEach((r: any, i: number) => {
    const label = r?.finding_id ? `response to '${r.finding_id}'` : `response #${i + 1}`
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      problems.push(`${label} is not an object`)
      return
    }
    if (!DISPOSITIONS.has(r.disposition)) problems.push(`${label} has invalid disposition '${r.disposition}' (${[...DISPOSITIONS].join("|")})`)
    // What the fix changed must exist, like a finding's artifact_ref.
    if (typeof r.artifact_change === "string" && r.artifact_change.trim() && opts.artifactExists && !opts.artifactExists(r.artifact_change)) {
      problems.push(`${label} claims a change in '${r.artifact_change}', which names no existing file in the run directory or the project`)
    }
    // A rebuttal's evidence is held to the same backing rule as a finding's: a recorded artifact
    // from this round, since one from an earlier revision cannot speak for the design under review.
    const why = r.disposition === "rebut" && r.refutation_evidence?.verification === "verified" ? unbackedReason(state, r.refutation_evidence, { round: state.round }) : null
    if (why) problems.push(`${label} claims verified ${r.refutation_evidence.class} evidence with ${why}; record it with design_record_evidence and cite its id as refutation_evidence.artifact_id`)
    // An id is an id: an array or a number is not coerced into one (`["F-001"]` used to answer F-001).
    if (typeof r.finding_id !== "string" || !r.finding_id.trim()) {
      problems.push(`${label} finding_id must be a non-empty string naming a finding on the board (${[...open].join(", ") || "none"})`)
      return
    }
    const id = r.finding_id
    if (!open.has(id)) problems.push(`${label} does not name a finding on the board (${[...open].join(", ") || "none"})`)
    else if (seen.has(id)) problems.push(`duplicate response for '${id}'`)
    else seen.add(id)
  })
  // A gating finding the Architect simply omits would leave the board as soon as the Falsifier did
  // not re-raise it. One the Architect has never answered therefore needs a disposition; one already
  // answered (which then awaits the user's ruling) or already ruled on does not.
  const unanswered = (state.open_findings || []).filter(
    (f: any) => isGating(f) && !f.disposition && !seen.has(String(f.id)) && !adjudicationFor(state, f.id, state.round),
  )
  if (unanswered.length) {
    problems.push(
      `no disposition for ${unanswered.map((f: any) => `'${f.id}' (${f.severity}, ${f.status})`).join(", ")}: ` +
        `every open blocker/major that gates convergence needs fix | rebut | accept_risk | simplify | wont_fix`,
    )
  }
  return problems
}

// Does the finding cite an evidence artifact recorded in the given round?
function freshEvidenceFor(state: any, finding: any, round: number) {
  const aid = finding?.evidence?.artifact_id
  if (!aid) return false
  const rec = (state?.evidence || []).find((e: any) => e.id === aid)
  return !!rec && rec.round === round
}

// The user's adjudication of a finding in a given round, if any.
export function adjudicationFor(state: any, id: string, round: number): string | null {
  const a = state?.adjudications?.[id]
  if (!a) return null
  if (typeof a === "string") return a // pre-v5 state (the plugin migrates these)
  return a.round === round ? a.decision : null
}

// The validation ladder for one verdict finding and the Architect's response.
export function classifyFinding(state: any, f: any, resp?: any) {
  if (!isCited(f) || !f?.artifact_ref?.trim()) return { status: "rejected_noise", contested: false }
  // Another subsystem's concern is advisory here, unless it is a verified blocker/major against this design.
  if (!categoryInScope(state, f.category) && !(isBindingEvidence(f) && GATE_SEVERITIES.has(f.severity))) return { status: "advisory", contested: false }
  let base: string
  if (f.action === "needs_adjudication" || f?.evidence?.verification === "disputed") base = "needs_adjudication"
  else if (isBindingEvidence(f)) base = "binding"
  else if (isSupportedEvidence(f)) base = "supported"
  else base = "plausible"
  // The Falsifier put this to the user: the Architect's answer is a proposal until the user rules.
  if (f.action === "needs_adjudication") return { status: "needs_adjudication", contested: isBindingEvidence(f) && GATE_SEVERITIES.has(f.severity) }
  const gateWorthy = base === "binding" && GATE_SEVERITIES.has(f.severity)
  const disposition = resp?.disposition
  if (disposition === "fix" || disposition === "simplify") {
    // A root cannot edit a subsystem's design: its fix stays open (gating) so that subsystem is reopened to make it.
    return delegatesToSubsystem(state, f) ? { status: base, contested: false } : { status: "resolved", contested: false }
  }
  if (disposition === "accept_risk" || disposition === "wont_fix") {
    // Waiving a verified blocker/major is the user's call, not the Architect's.
    return gateWorthy ? { status: "needs_adjudication", contested: true } : { status: "accepted_risk", contested: false }
  }
  if (disposition === "rebut") {
    // A rebut closes a finding only with verified strong evidence, backed like a finding's (and recorded this round).
    const ev = resp?.refutation_evidence
    if (STRONG_EVIDENCE.has(ev?.class) && ev?.verification === "verified" && !unbackedReason(state, ev, { round: state.round })) return { status: "resolved", contested: false }
    return { status: "needs_adjudication", contested: gateWorthy }
  }
  return { status: base, contested: false }
}

// A finding the user ruled stands: from then on an ordinary verified one the Architect must answer.
function asRatified(f: any) {
  return { ...f, action: "open", evidence: { ...(f?.evidence || {}), class: "authoritative", verification: "verified" } }
}

// The user's "reopen": a finding waiting on their ruling becomes a ratified one; any other re-runs the ladder.
export function reopenStatus(state: any, f: any) {
  const raw = rawFinding(state, f)
  const { status } = classifyFinding(state, raw)
  if (status !== "needs_adjudication") return { status, ratified: false }
  return { status: classifyFinding(state, asRatified(raw)).status, ratified: true }
}

// A decompose root's finding aimed at one of its subsystems (fixable only inside that subsystem).
function delegatesToSubsystem(state: any, f: any) {
  if (!state?.decompose || state.parent_slug || !f?.subsystem_ref) return false
  return (state.subsystems || []).some((s: any) => subsystemMatches(s, f.subsystem_ref))
}

// The verdict form of a stored finding (for re-running the ladder on it).
export function rawFinding(state: any, f: any) {
  const raw = (state?.verdicts?.[f.round]?.findings || []).find((x: any) => x.id === f.id)
  return raw || { ...f, evidence: { class: f.evidence_class, verification: f.verification } }
}

// A held finding carried into a later round: the user's ruling or the Architect's new answer applies.
function carryFinding(state: any, f: any, resp: any) {
  const adj = adjudicationFor(state, f.id, f.round)
  if (adj === "resolved" || adj === "accepted_risk") return { ...f, status: adj, contested: false, decided_by: "user" }
  if (!resp && adj !== "binding") return f
  const raw = rawFinding(state, f)
  const { status, contested } = classifyFinding(state, adj === "binding" ? asRatified(raw) : raw, resp)
  return { ...f, status, contested, disposition: resp?.disposition ?? f.disposition }
}

function riskKey(f: any) {
  return `${f.id}@${f.round ?? ""}`
}

// The accepted-risk ledger updated with findings' current statuses (a reopened risk leaves it).
export function mergeRisks(ledger: any[], findings: any[]) {
  const out = new Map<string, any>((ledger || []).map((r: any) => [riskKey(r), r]))
  for (const f of findings || []) {
    if (f.status !== "accepted_risk") {
      out.delete(riskKey(f))
      continue
    }
    out.set(riskKey(f), {
      id: f.id,
      round: f.round ?? null,
      severity: f.severity,
      category: f.category,
      claim: f.claim,
      accepted_by: f.decided_by === "user" ? "user" : f.disposition || "user",
    })
  }
  return [...out.values()]
}

// A child's unresolved findings and accepted risks, compact, for the root's integration review.
export function looseEnds(child: any) {
  const item = (f: any, status: string) => ({
    subsystem: child.namespace || child.slug,
    id: f.id,
    severity: f.severity,
    category: f.category,
    status,
    claim: String(f.claim || "").slice(0, 200),
  })
  // The same idea of "closed" as everywhere else (decomposition.ts uses isSettled), plus rejected noise.
  const open = (child.open_findings || []).filter((f: any) => !(isSettled(f) || f.status === "rejected_noise"))
  return [...open.map((f: any) => item(f, f.status)), ...mergeRisks(child.risks || [], child.open_findings).map((r: any) => item(r, "accepted_risk"))]
}

export function applyValidation(state: any, round: number, verdict: any, response: any) {
  const respById: Record<string, any> = {}
  for (const r of response?.responses || []) respById[r.finding_id] = r
  const prevResolved = new Set<string>((state.history || []).flatMap((h: any) => h.resolved_ids || []))
  const prev: any[] = state.open_findings || []
  // Accepted risks outlive the round that produced them.
  state.risks = mergeRisks(state.risks || [], prev)
  const ids = new Set<string>((verdict?.findings || []).map((f: any) => f.id))
  // A finding waiting on the user stays on the board until decided, even if not re-raised; so does a
  // gating finding the Architect has never answered, since a round can be interrupted before the
  // answer (a stalled session, a stop). It leaves the board only through a disposition or a ruling.
  const carried = prev
    .filter((f: any) => (f.held || (isGating(f) && !f.disposition)) && f.round < round && !ids.has(f.id))
    .map((f: any) => carryFinding(state, f, respById[f.id]))

  state.open_findings = (verdict?.findings || []).map((f: any) => {
    const resp = respById[f.id]
    // A user adjudication for this round wins; "binding" (reopened) leaves the Architect to answer it.
    const adj = adjudicationFor(state, f.id, round)
    let { status, contested } = classifyFinding(state, adj === "binding" ? asRatified(f) : f, resp)
    if (adj === "resolved" || adj === "accepted_risk") {
      status = adj
      contested = false
    }
    return {
      id: f.id,
      severity: f.severity,
      category: f.category,
      claim: f.claim,
      counterexample: f.counterexample || "",
      suggested_direction: f.suggested_direction || "",
      evidence_class: f?.evidence?.class || null,
      verification: f?.evidence?.verification || null,
      requirement_ids: f.requirement_ids || [],
      constraint_ref: f.constraint_ref || null,
      artifact_ref: f.artifact_ref || "",
      action: f.action || "open",
      subsystem_ref: f.subsystem_ref || null,
      status,
      contested,
      disposition: resp?.disposition || null,
      decided_by: adj === "resolved" || adj === "accepted_risk" ? "user" : null,
      regression: prevResolved.has(f.id),
      round,
    }
  }).concat(carried)
  return state.open_findings
}

// Findings that could actually gate convergence (verified, cited, artifact-backed), including verified
// ones the Falsifier put to the user or outside the run's domains: they still mean the design was not stable.
export function isNewGateFinding(f: any) {
  return (
    GATE_SEVERITIES.has(f?.severity) &&
    isBindingEvidence(f) &&
    isCited(f) &&
    !!f?.artifact_ref?.trim()
  )
}

export function countNewGate(verdict: any) {
  return (verdict?.findings || []).filter(isNewGateFinding).length
}

export function openGate(state: any) {
  return state.open_findings.filter(isGating).length
}

export function beginRound(state: any) {
  state.round += 1
  state.phase = "falsifying"
}

export function scoreFor(state: any) {
  const openB = state.open_findings.filter((f: any) => f.severity === "blocker" && isGating(f)).length
  const openM = state.open_findings.filter((f: any) => f.severity === "major" && isGating(f)).length
  const supportedM = state.open_findings.filter((f: any) => f.severity === "major" && f.status === "supported").length
  const minors = state.open_findings.filter((f: any) => f.severity === "minor" && !isSettled(f)).length
  const gaps = (state.coverage?.gaps || []).length
  return Math.max(0, 100 - openB * 25 - openM * 10 - supportedM * 4 - minors * 2 - gaps * 3)
}

// The board is clean when no blocker gates, majors are within threshold, and coverage is complete.
export function boardClean(state: any) {
  return gateClear(state) && (state.coverage?.gaps || []).length === 0
}

// No gating blocker, and gating majors within threshold.
function gateClear(state: any) {
  const openBlockers = state.open_findings.filter((f: any) => f.severity === "blocker" && isGating(f)).length
  const openMajors = state.open_findings.filter((f: any) => f.severity === "major" && isGating(f)).length
  return openBlockers === 0 && openMajors <= state.budgets.majors_threshold
}

// Pre-decomposition rounds do not count against integration budget or convergence.
export function integrationBase(state: any) {
  const n = Number(state?.integration_base_round)
  return state?.integration_base_round != null && Number.isFinite(n) && n > 0 ? n : 0
}

// A parent block holds a subsystem's acceptance for one full round; the root then re-verifies.
export function parentBlockHolds(state: any) {
  if (!state?.acceptance_blocked_by_parent) return false
  const since = Number(state.parent_block_round)
  if (state.parent_block_round == null || !Number.isFinite(since)) return true
  return state.round <= since
}

export function decidePhase(state: any) {
  const verdict = state.verdicts[state.round]
  const selfCert = !!(verdict && verdict.no_new_falsifiable_claim === true)
  const clean = boardClean(state)
  const withinBudget = !state.budgets.max_spec_lines || (state.spec_lines || 0) <= state.budgets.max_spec_lines
  const base = integrationBase(state)
  const recent = (state.history || []).filter((h: any) => (h.round || 0) > base).slice(-state.budgets.k)
  const settled = recent.length >= state.budgets.k
  // Diminishing returns: exactly one new validated finding per round for k rounds.
  const diminishing = settled && recent.every((h: any) => (h.new_validated_gate || 0) === 1)
  // Minor-only returns: k rounds that found only minors; the minors are the reservations (quiet rounds still await self-cert).
  const minorOnly = settled && recent.every((h: any) => !h.new_validated_gate && !h.blockers && !h.majors && (h.minors || 0) > 0)
  // A decomposed root accepts only once required subsystems are accepted and all requirements traced.
  const ready =
    clean &&
    withinBudget &&
    !parentBlockHolds(state) &&
    !state.traceability_blocked &&
    !state.interface_blocked &&
    childrenGate(state) === "ready" &&
    traceabilityGaps(state).length === 0 &&
    interfaceGaps(state).length === 0

  const allowAccepted = state.allowAccepted !== false

  // Strict convergence: ready, self-certified, and k clean rounds.
  if (ready && selfCert && state.rounds_without_new_gate >= state.budgets.k) return "converged"

  // Accepted with reservations: ready and diminishing returns (never when strict).
  if (allowAccepted && ready && (diminishing || minorOnly)) {
    return "accepted_with_reservations"
  }

  if (state.round - base >= state.budgets.max_rounds) return allowAccepted && ready ? "accepted_with_reservations" : "budget_stopped"

  // No progress: the unresolved gating findings have not decreased across m rounds.
  if (state.gate_stall_streak >= state.budgets.m) return "no_progress"

  return "designing"
}

// The single source of truth for finishing a round (shared by design_respond and tests).
export function recordRound(state: any, response: any, reviewedRevision: string) {
  const round = state.round
  const verdict = state.verdicts[round]
  applyValidation(state, round, verdict, response)
  // A finding that needs the user's ruling is surfaced, and held on the board until decided.
  for (const f of state.open_findings) {
    f.held = awaitsUser(f)
    if (f.held) addEscalation(state, { requirement_id: f.id, kind: "finding", round: f.round, reason: `${f.severity} ${f.id}: ${adjudicationWhy(f)}` })
  }
  // Drop escalations whose finding is no longer present before scoring the round.
  withdrawStaleEscalations(state)
  // Adjudications only ever apply to their own round.
  for (const [id, a] of Object.entries(state.adjudications || {})) {
    if (a && typeof a === "object" && Number((a as any).round) < round) delete state.adjudications[id]
  }
  const newGate = countNewGate(verdict)
  state.rounds_without_new_gate = newGate === 0 ? (state.rounds_without_new_gate || 0) + 1 : 0
  const gate = openGate(state)
  // Progress is the Architect's: findings held over from earlier rounds for the user do not stall it.
  const roundGate = state.open_findings.filter((f: any) => f.round === round && isGating(f)).length
  const last = state.history[state.history.length - 1]
  const prevGate = last ? (last.round_gate ?? last.gate) : null
  state.gate_stall_streak = roundGate > 0 ? (prevGate !== null && roundGate >= prevGate ? (state.gate_stall_streak || 0) + 1 : 1) : 0

  const findings = verdict?.findings || []
  const resolvedIds = state.open_findings.filter((f: any) => f.status === "resolved").map((f: any) => f.id)
  const simplifications = (response?.responses || []).filter((r: any) => r.disposition === "simplify").length
  state.history.push({
    round,
    revision_reviewed: reviewedRevision,
    blockers: findings.filter((f: any) => f.severity === "blocker").length,
    majors: findings.filter((f: any) => f.severity === "major").length,
    minors: findings.filter((f: any) => f.severity === "minor").length,
    new_validated_gate: newGate,
    gate,
    round_gate: roundGate,
    contested: state.open_findings.filter((f: any) => f.contested).length,
    score: scoreFor(state),
    coverage_gaps: [...(state.coverage.gaps || [])],
    resolved_ids: resolvedIds,
    simplifications,
    spec_lines: state.spec_lines,
    verdict: verdict?.verdict || "unknown",
  })
  state.phase = gateAcceptance(state, decidePhase(state))
  return { newGate, gate, phase: state.phase }
}

// Verified blockers/majors the Architect closed this round on its own word (fix/simplify).
export function unverifiedFixes(state: any) {
  return (state.open_findings || []).filter(
    (f: any) =>
      f.status === "resolved" &&
      f.decided_by !== "user" &&
      (f.disposition === "fix" || f.disposition === "simplify") &&
      GATE_SEVERITIES.has(f.severity) &&
      STRONG_EVIDENCE.has(f.evidence_class) &&
      f.verification === "verified",
  )
}

// Requirements that joined a confirmed ledger in `round` or later. A requirement carries the round
// it was added in (the one in flight, or the last one scored when it arrives between two).
export function requirementsAddedSince(state: any, round: number): string[] {
  return (state.requirements?.items || []).filter((r: any) => r.added && Number(r.added.round) >= round).map((r: any) => r.id)
}

// Requirements no review has held the design to: added after the current round began, so its
// Falsifier started without them. The first round that begins afterwards reviews them.
export function unreviewedRequirements(state: any): string[] {
  return requirementsAddedSince(state, state.round)
}

// An acceptance waits for one more Falsifier pass when it would rest on fixes nobody has attacked,
// or on a ledger that grew after the round began: the design would be accepted against a
// requirement it was never reviewed for.
export function gateAcceptance(state: any, phase: string) {
  state.verify = null
  const ids = unverifiedFixes(state).map((f: any) => f.id)
  if (!isAcceptedTerminal(phase) || (ids.length === 0 && unreviewedRequirements(state).length === 0)) return phase
  state.verify = { target: phase, ids, round: state.round }
  return "designing"
}

// The verification verdict settles it: the acceptance stands, or the run goes on (or stops at budget).
// It stands only on a clean board: the verification round is narrower than a full one (it re-checks
// fixes, it does not survey), so it can slide the examined window off the only round that looked at
// some dimension. An acceptance with a coverage gap would contradict decidePhase on the same state.
// A requirement added during the verification round itself asks for one more, for the same reason
// the first was run.
export function settleVerification(state: any) {
  const target = state.verify?.target
  state.verify = null
  if (boardClean(state)) {
    if (unreviewedRequirements(state).length === 0) return target
    state.verify = { target, ids: [], round: state.round }
    return "designing"
  }
  return state.round - integrationBase(state) > state.budgets.max_rounds ? "budget_stopped" : "responding"
}

// After a user ruling on the last scored round: finish a run that now qualifies for acceptance.
export function rescore(state: any) {
  const last = state.history?.[state.history.length - 1]
  if (!last || last.round !== state.round || state.dispatch) return false
  if (!["designing", "budget_stopped", "no_progress"].includes(state.phase)) return false
  const next = gateAcceptance(state, decidePhase(state))
  if (!isAcceptedTerminal(next) && !state.verify) return false
  state.phase = next
  state.stop_reason = null
  return true
}

// Dimensions the Falsifier examined within the last k rounds (since integration began).
export function recentlyExamined(state: any) {
  const from = Math.max(integrationBase(state), state.round - (state.budgets?.k || 1)) + 1
  const out = new Set<string>()
  for (const [r, v] of Object.entries(state.verdicts || {}) as [string, any][]) {
    if (Number(r) < from || Number(r) > state.round) continue
    for (const d of v?.coverage?.examined || []) out.add(String(d))
  }
  return [...out]
}

function cell(text: any) {
  return String(text == null ? "" : text).replace(/[\r\n]+/g, " ").replace(/\|/g, "/")
}

export function renderOpenIssues(state: any) {
  const findingRow = (f: any) =>
    `| ${f.id}${f.subsystem ? ` (${f.subsystem})` : ""} | ${f.severity} | ${f.category} | ${f.status}${f.contested ? " (contested)" : ""} | ${cell(f.claim).slice(0, 120)} |`
  const rows = state.open_findings
    .filter((f: any) => !isSettled(f))
    .map(findingRow)
  // A root's release record carries its subsystems' unresolved findings as well.
  const childRows = (state.children || []).flatMap((c: any) => (Array.isArray(c.findings) ? c.findings : [])).map(findingRow)
  rows.push(...childRows)
  // Accepted risks from the root and every child are residual risks. A child's accepted
  // risk is part of the root's release record even when the root never raised it itself.
  // Keep the subsystem in the dedupe key: F-008 may exist in more than one child.
  const childRisks = (state.children || []).flatMap((c: any) => Array.isArray(c.risks) ? c.risks : [])
  const allRisks = [...mergeRisks(state.risks || [], state.open_findings), ...childRisks]
  const seenRisks = new Set<string>()
  const risks = allRisks.filter((r: any) => {
    const key = `${r.subsystem || ""}:${r.id}@${r.round ?? ""}`
    if (seenRisks.has(key)) return false
    seenRisks.add(key)
    return true
  }).map(
    (r: any) => `| ${r.id}${r.subsystem ? ` (${r.subsystem})` : ""} | ${r.severity} | ${r.category} | ${r.accepted_by} | ${cell(r.claim).slice(0, 120)} |`,
  )
  // A fix made after the last verdict was filed was never reviewed again. An acceptance resting on
  // minors fixed in the final revision reads, without this, as an acceptance with nothing
  // outstanding (seen in the first pilot: "residual findings: none" under accepted_with_reservations).
  const unreviewed = TERMINAL.has(state.phase)
    ? state.open_findings.filter((f: any) => f.round === state.round && f.status === "resolved" && ["fix", "simplify"].includes(f.disposition))
    : []
  const escs = allEscalations(state)
  return `# Open Issues

Run: ${state.slug} (${state.system})
Terminal phase: ${state.phase}${state.stop_reason ? ` (${state.stop_reason})` : ""}
Final revision: ${state.design_revision}
Rounds: ${state.round}

## Residual findings

| ID | Severity | Category | Status | Claim |
| --- | --- | --- | --- | --- |
${rows.length ? rows.join("\n") : "| - | - | - | - | none |"}

## Fixed in the final revision, not reviewed again

${
  unreviewed.length
    ? `The run ended on the round-${state.round} verdict. These findings were fixed in ${state.design_revision} after it was filed, and no review has checked the fixes:\n\n| ID | Severity | Category | Status | Claim |\n| --- | --- | --- | --- | --- |\n${unreviewed.map(findingRow).join("\n")}`
    : "none"
}

## Accepted risks

| ID | Severity | Category | Accepted by | Claim |
| --- | --- | --- | --- | --- |
${risks.length ? risks.join("\n") : "| - | - | - | - | none |"}

## Escalations

${escs.length ? escs.map((e: any) => `- ${e.requirement_id}: ${e.reason} (${e.status})`).join("\n") : "none"}

## Coverage gaps

${(state.coverage?.gaps || []).length ? state.coverage.gaps.join(", ") : "none"}
`
}

export function renderRequirements(state: any) {
  const rows = state.requirements.items.map((r: any) => `| ${r.id} | ${r.priority} | ${cell(r.text)}${r.added ? ` (added v${r.added.version}, round ${r.added.round})` : ""}${r.amended?.length ? ` (amended v${r.amended.at(-1).version})` : ""} | ${cell(r.acceptance)} |`)
  return `# Requirements (version ${state.requirements.version}, ${state.requirements.frozen ? "frozen" : "draft"})

| ID | Priority | Requirement | Acceptance criteria |
| --- | --- | --- | --- |
${rows.length ? rows.join("\n") : "| - | - | none | - |"}
`
}

// `compact` leaves out what no agent needs on every tool response (the round history and the
// decision ledger); design_status returns the full summary. It is what record_evidence,
// record_decision, submit_verdict and respond return, so it is read dozens of times per run.
export function summarize(state: any, opts: { compact?: boolean } = {}) {
  const full = opts.compact !== true
  return {
    slug: state.slug,
    system: state.system,
    phase: state.phase,
    round: state.round,
    revision: state.design_revision,
    decompose: state.decompose === true,
    decomposition: state.decompose
      ? {
          mode: state.decomposition_mode || "confirm",
          ready: state.decomposition_ready === true,
          error: state.decomposition_error || null,
          drift: state.decomposition_drift === true,
        }
      : null,
    ...(full ? { integration_base_round: state.integration_base_round ?? null } : {}),
    preset: state.preset || state.budgets?.mode || "fast",
    budgets: state.budgets,
    spec: { lines: state.spec_lines || 0, budget: state.budgets.max_spec_lines ?? null },
    requirements: { version: state.requirements.version, frozen: state.requirements.frozen, count: state.requirements.items.length },
    ...(full
      ? { decisions: state.decisions.map((d: any) => ({ id: d.id, status: d.status, supersede_count: d.supersede_count })) }
      : { decision_count: state.decisions.length }),
    evidence_count: state.evidence.length,
    suspect_evidence: (state.evidence || []).filter((e: any) => !!e.suspect).length,
    delivery_pending: pendingEscalationsOf(state).filter((e: any) => e?.notified !== true).length,
    held_findings: state.open_findings.filter((f: any) => f.held === true && !isSettled(f)).length,
    open_findings: state.open_findings
      .filter((f: any) => !isSettled(f))
      .map((f: any) => ({ id: f.id, severity: f.severity, status: f.status, contested: f.contested === true, regression: f.regression })),
    coverage_gaps: state.coverage.gaps,
    interface_gaps: state.interface_gaps || [],
    interface_blocked: state.interface_blocked === true,
    ...(full ? { history: state.history } : {}),
    paused: state.paused === true,
    stop_reason: state.stop_reason || null,
    dispatch: state.dispatch ? { role: state.dispatch.role, round: state.dispatch.round, child: state.dispatch.child_session_id } : null,
    escalation: state.escalation,
    escalations: allEscalations(state),
    ...(full ? { residual: state.residual } : {}),
    updated_at: state.updated_at,
  }
}

// A run's command trace, as design_status reports it: how many commands its agents ran, and how
// many had an exit status that is not the check's own or reported a failure.
export function commandTraceSummary(trace: any[]) {
  const list = trace || []
  return { count: list.length, flagged: list.filter((t) => !!t?.problem).length }
}

// The commands an agent's previous turn ran whose recorded exit status misleads. The latest turn
// in the trace for that session is the previous one: the turn being dispatched has not run yet.
export function flaggedLastTurn(trace: any[], sessionID: string | undefined): any[] {
  const mine = (trace || []).filter((t) => t?.session === sessionID && t.turn)
  const lastTurn = mine.at(-1)?.turn
  return mine.filter((t) => t.turn === lastTurn && t.problem)
}

// A run's refusal log, as design_status reports it: how often its agents were refused, and by which tool.
export function refusalSummary(refusals: any[]) {
  const list = refusals || []
  const by_tool: Record<string, number> = {}
  for (const r of list) by_tool[r?.tool] = (by_tool[r?.tool] || 0) + 1
  return {
    count: list.length,
    by_tool,
    recent: list.slice(-5).map((r) => ({ at: r.at, role: r.role, tool: r.tool, error: r.error })),
  }
}

// extras carries plugin-only context: the design directory and effective shell policy.
// How many standing decisions an Architect is given in full, newest first. Rationale and
// alternatives are what make a decision costly to carry, and every round used to carry all of them:
// the hand-off doubled between the fourth and the twentieth round of a deep run on that alone.
export const DECISION_WINDOW = 16

// The standing decisions, the newest `DECISION_WINDOW` in full and the rest as their id and text.
export function decisionsFor(state: any) {
  const standing = (state.decisions || []).filter((d: any) => d.status !== "superseded")
  const older = Math.max(0, standing.length - DECISION_WINDOW)
  return [
    ...standing.slice(0, older).map((d: any) => ({ id: d.id, decision: d.decision, summary_only: true })),
    ...standing.slice(older),
  ]
}

export function handoff(
  state: any,
  role: string,
  extras: { designDir?: string; shellPolicy?: string; looseEnds?: any[]; scratchDir?: string; constraintIds?: string[]; specLines?: number } = {},
) {
  return {
    run_id: state.run_id,
    slug: state.slug,
    role,
    phase: state.phase,
    round: state.round,
    design_revision: state.design_revision,
    design_dir: extras.designDir || `docs/design/${state.slug}`,
    scratch_dir: extras.scratchDir || null,
    requirements: state.requirements,
    // The ids a finding's constraint_ref may name: what the constraints document defines right now.
    // Without the list an agent could only guess what the plugin would recognize there.
    constraints: {
      file: CONSTRAINTS_FILE,
      ids: extras.constraintIds || [],
      rule: extras.constraintIds?.length
        ? "every id a constraint_ref names must stand in the file, which defines these; a reference without an id must quote the file"
        : "the file defines no ids, so a constraint_ref is taken as given (the protocol says how ids are defined)",
    },
    // The Falsifier stays independent: it never sees the Architect's rationale.
    decisions: role === "falsifier" ? [] : decisionsFor(state),
    superseded_decisions: role === "falsifier" ? [] : (state.decisions || []).filter((d: any) => d.status === "superseded").map((d: any) => d.id),
    // Evidence of this round and the previous one, with the command behind each id: enough for the
    // Architect to re-run the checks behind the findings it answers, and for the Falsifier to
    // re-check the Architect's rebuttals. Older records cannot be cited anyway (a binding claim
    // needs evidence recorded this round), so listing every round's only grew the hand-off.
    evidence: state.evidence
      .filter((e: any) => (Number(e.round) || 0) >= state.round - 1)
      .map((e: any) => ({ id: e.id, class: e.class, round: e.round, recorded_by: e.recorded_by || null, command: e.command, exit_code: e.exit_code ?? null, ...(e.suspect ? { suspect: e.suspect } : {}) })),
    evidence_count: state.evidence.length,
    open_findings: state.open_findings.filter((f: any) => !isSettled(f)),
    // New findings are numbered from here; an old id means a re-raise of that finding.
    next_finding_id: nextFindingId(state),
    coverage: state.coverage,
    budgets: state.budgets,
    // The design's size against its budget (what the budget counts is in the protocol): as it is on
    // disk when the plugin supplies that, else as of the last revision.
    spec: { lines: extras.specLines ?? (state.spec_lines || 0), budget: state.budgets?.max_spec_lines ?? null },
    integration_base_round: state.integration_base_round ?? null,
    rubric: { version: 1, thresholds: { majors: state.budgets.majors_threshold, k: state.budgets.k } },
    escalations: allEscalations(state),
    // Scale/config context: namespace, parent, rejection, subsystems, traceability.
    namespace: state.namespace || null,
    parent_slug: state.parent_slug || null,
    parent_blocks: state.parent_blocks || [],
    parent_block_findings: state.parent_block_findings || [],
    acceptance_blocked_by_parent: state.acceptance_blocked_by_parent || null,
    domains: state.domains || [],
    subsystems: (state.subsystems || []).map((s: any) => ({
      name: s.name,
      namespace: s.namespace,
      title: s.title || null,
      required: s.required !== false,
      depends_on: s.depends_on || [],
      provides: s.provides || [],
      requires: s.requires || [],
    })),
    // Subsystems' unresolved/accepted findings: the root's Falsifier otherwise never sees cross-subsystem gaps they left.
    subsystem_loose_ends: extras.looseEnds || [],
    children: state.children || [],
    waiting_on: state.waiting_on || [],
    traceability: state.traceability || [],
    interfaces: state.interfaces || [],
    interface_gaps: interfaceGaps(state),
    config: {
      preset: state.preset || state.budgets?.mode || "fast",
      models: state.models || {},
      shellPolicy: extras.shellPolicy || state.shellPolicy || "guarded",
      strict: state.allowAccepted === false,
      max_parallel: state.max_parallel ?? null,
    },
  }
}
