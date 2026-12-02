// Where the plugin keeps its own files, and where a worktree keeps its design runs. Synchronous and
// small: the server resolves these on hot paths, and the TUI's poll uses the same functions.
import { existsSync, readdirSync, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

export function dataDir() {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode-crucible")
}

// The session registry: which session drives which runs.
export function registryFile() {
  return path.join(dataDir(), "sessions.json")
}

// User-facing notices, tailed by the TUI and shown as toasts (V2 has no server-side toast API).
export function notificationsFile() {
  return path.join(dataDir(), "notifications.jsonl")
}

// Candidate docs/design roots for a worktree (canonical plus an immediate subdirectory's), sorted.
// A monorepo may keep its designs under one package rather than at the root.
export function designRoots(dir: string): string[] {
  const roots: string[] = []
  const direct = path.join(dir, "docs", "design")
  if (existsSync(direct)) roots.push(direct)
  try {
    const nested = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(dir, e.name, "docs", "design"))
      .filter((p) => existsSync(p))
      .sort()
    roots.push(...nested)
  } catch {
    // unreadable worktree: the canonical root is all there is
  }
  return roots
}

// Resolve a run's directory: the design root already holding the slug, else the canonical docs/design/<slug>.
export function designDir(dir: string, slug: string): string {
  const canonical = path.join(dir, "docs", "design", slug)
  if (existsSync(canonical)) return canonical
  for (const root of designRoots(dir)) {
    const candidate = path.join(root, slug)
    if (existsSync(candidate)) return candidate
  }
  return canonical
}

// The run directory relative to the worktree, as agents address it.
export function relDesignDir(dir: string, slug: string): string {
  return (path.relative(dir, designDir(dir, slug)) || ".").split(path.sep).join("/")
}

export function stateFile(dir: string, slug: string): string {
  return path.join(designDir(dir, slug), ".crucible", "state.json")
}
