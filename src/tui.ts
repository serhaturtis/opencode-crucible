import type { Plugin } from "@opencode/plugin/tui"
import { createElement, insert, setProp } from "@opentui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync, type BigIntStats } from "node:fs"
import { join } from "node:path"
import { designRoots, notificationsFile, registryFile } from "./paths.ts"
import {
  SPINNER,
  commonPrefix,
  currentEffort,
  damagedRun,
  effortLead,
  groupEfforts,
  isVisible,
  partitionEfforts,
  sidebarLines,
  sortEfforts,
  subsystemCounts,
  summary,
  type Run,
  type SidebarData,
  type Visibility,
} from "./tui-runs.ts"

const STALL_MS = (() => {
  const n = Number(process.env.CRUCIBLE_WATCHDOG_MS)
  return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000
})()

// Crucible TUI status panel: groups this worktree's runs by design, marks the session's
// current one, and manages show/hide preferences that never touch the design files.

type Child = string | number | boolean | null | undefined | object | (() => Child)

function element(tag: string, props: Record<string, unknown>, children: Child[] = []) {
  const node = createElement(tag)
  for (const [key, value] of Object.entries(props)) if (value !== undefined) setProp(node, key, value)
  for (const child of children) if (child !== null && child !== undefined && child !== false) insert(node, child)
  return node
}
const text = (props: Record<string, unknown>, children: Child[]) => element("text", props, children)
const box = (props: Record<string, unknown>, children: Child[] = []) => element("box", props, children)

// Parsed files keyed by path, re-read only when their size or modification time changes. The
// sidebar polls every two seconds over every run in the worktree (dozens of 100 KB+ state files on
// an active one); parsing is what it must not repeat. Nothing here mutates a cached value.
// Parsed files keyed by path, re-read only when the file has changed. The sidebar polls every two
// seconds over every run in the worktree (dozens of 100 KB+ state files on an active one); parsing
// is what it must not repeat. Nothing here mutates a cached value.
//
// What counts as "changed": inode, size, nanosecond mtime, and the last bytes of the file. The inode
// alone is not enough: the server writes atomically (a rename over the old file), which frees the
// old inode number, and the filesystem hands that number straight back to the next write. Two
// same-size saves within one kernel tick then share inode, size and timestamp. The tail differs for
// any two saves at least a millisecond apart, since the server writes `updated_at` last.
const TAIL_BYTES = 96
const fileCache = new Map<string, { ino: bigint; size: number; mtimeNs: bigint; tail: string; mtimeMs: number; value: any }>()
function readTail(file: string, size: number): string {
  if (size <= 0) return ""
  try {
    const fd = openSync(file, "r")
    try {
      const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES))
      const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length)
      return buffer.subarray(0, read).toString("latin1")
    } finally {
      closeSync(fd)
    }
  } catch {
    return ""
  }
}
export function readJsonCached(file: string): any {
  let st: BigIntStats
  try {
    st = statSync(file, { bigint: true })
  } catch {
    fileCache.delete(file)
    return undefined
  }
  const size = Number(st.size)
  const tail = readTail(file, size)
  const cached = fileCache.get(file)
  if (cached && cached.ino === st.ino && cached.size === size && cached.mtimeNs === st.mtimeNs && cached.tail === tail) return cached.value
  try {
    const value = JSON.parse(readFileSync(file, "utf8"))
    if (fileCache.size > 5000) fileCache.clear()
    fileCache.set(file, { ino: st.ino, size, mtimeNs: st.mtimeNs, tail, mtimeMs: Number(st.mtimeNs) / 1_000_000, value })
    return value
  } catch {
    return undefined
  }
}

// The run layout is <worktree>/docs/design/<slug> (see paths.ts for how roots are found).
function runStateFile(designRoot: string, slug: string) {
  return join(designRoot, slug, ".crucible", "state.json")
}

// The design root that actually holds this slug's state, or null.
function findRunRoot(directory: string, slug: string): string | null {
  for (const root of designRoots(directory)) {
    try {
      statSync(runStateFile(root, slug))
      return root
    } catch {
    }
  }
  return null
}

function registryEntry(sessionID: string) {
  return readJsonCached(registryFile())?.[sessionID]
}

function currentSlug(directory: string, sessionID: string) {
  try {
    const entry = registryEntry(sessionID)
    if (!entry) return null
    const runs = entry.runs || {}
    const candidates: string[] = [entry.current, entry.slug, ...Object.keys(runs)].filter(Boolean)
    for (const slug of candidates) {
      const dir = runs[slug]?.dir || directory
      if (findRunRoot(dir, slug) || findRunRoot(directory, slug)) return slug
    }
    return null
  } catch {
    return null
  }
}

function registryDirs(sessionID: string) {
  try {
    const entry = registryEntry(sessionID)
    const dirs = new Set<string>()
    if (entry?.runs) {
      for (const meta of Object.values(entry.runs) as any[]) if (meta?.dir) dirs.add(String(meta.dir))
    }
    return [...dirs]
  } catch {
    return [] as string[]
  }
}

function runs(directory: string): Run[] {
  const out: Run[] = []
  for (const root of designRoots(directory)) {
    let slugs: string[] = []
    try {
      slugs = readdirSync(root)
    } catch {
      continue
    }
    for (const slug of slugs) {
      const file = runStateFile(root, slug)
      const state = readJsonCached(file)
      if (state && typeof state === "object" && !Array.isArray(state)) out.push({ slug, state, mtime: fileCache.get(file)?.mtimeMs ?? 0 })
      else if (existsSync(file)) out.push(damagedRun(slug, fileCache.get(file)?.mtimeMs ?? 0))
    }
  }
  return out
}

// How often the sidebar and the notice tail look at their files (tests set it low).
const POLL_MS = Number(process.env.CRUCIBLE_TUI_POLL_MS) || 2000

// Include the dirs this session is bound to, then this worktree. A slug is listed once.
function collectRuns(directory: string, sessionID: string | undefined): Run[] {
  const dirs = Array.from(new Set([...(sessionID ? registryDirs(sessionID) : []), directory]))
  const bySlug = new Map<string, Run>()
  for (const d of dirs) for (const r of runs(d)) if (!bySlug.has(r.slug)) bySlug.set(r.slug, r)
  return [...bySlug.values()]
}

function Sidebar(context: any, sessionID: string, visibility: any) {
  const theme = context.theme
  const directory = context.location?.directory || process.cwd()
  const prefs = () => (visibility?.[directory] || {}) as Visibility

  // File reads happen on the slow poll; the spinner runs off its own fast tick.
  const refresh = (): SidebarData => {
    try {
      const cur = currentSlug(directory, sessionID)
      const efforts = groupEfforts(collectRuns(directory, sessionID))
      const { visible, hidden } = partitionEfforts(efforts, cur, prefs())
      return {
        cur,
        currentRoot: currentEffort(efforts, cur)?.root ?? null,
        efforts: visible,
        hidden,
        // Over every effort, shown or hidden, so hiding a design does not re-label the others.
        prefix: commonPrefix(efforts.map((effort) => effort.root)),
      }
    } catch {
      return { cur: null, currentRoot: null, efforts: [], hidden: 0, prefix: "" }
    }
  }

  const [data, setData] = createSignal(refresh())
  const [spin, setSpin] = createSignal(0)
  createEffect(() => {
    // Repaint as soon as this worktree's show/hide preferences change.
    void visibility?.[directory]
    setData(refresh())
  })
  const poll = setInterval(() => setData(refresh()), POLL_MS)
  const anim = setInterval(() => setSpin((v) => v + 1), 120)
  onCleanup(() => {
    clearInterval(poll)
    clearInterval(anim)
  })
  const frame = () => SPINNER[spin() % SPINNER.length]

  // The text is a pure function of the data (see sidebarLines), so it is tested without a renderer.
  const lines = () => sidebarLines(data(), frame(), Date.now(), STALL_MS)

  const lineProps = { fg: theme.text.muted, wrapMode: "none" as const, truncate: true, width: "100%" as const }
  return box({ flexDirection: "column", width: "100%" }, [
    text({ fg: theme.text.base, wrapMode: "none" as const, truncate: true, width: "100%" as const }, ["Crucible"]),
    // One multiline text node lets the sidebar's scrollbar own vertical overflow;
    // there is no artificial row cap.
    text(lineProps, [() => lines().join("\n")]),
  ])
}

// The show/hide manager. Visibility is TUI state only; selecting an option never
// deletes or moves a design directory.
async function manageDesigns(context: any, visibility: any, save: (mutation: (draft: any) => void) => Promise<void>) {
  const directory = context.location?.directory || process.cwd()
  const route = (() => {
    try {
      return context.ui.router.current()
    } catch {
      return null
    }
  })()
  const sessionID = route?.type === "session" ? route.sessionID : undefined
  const SHOW_ALL = "\u0000show-all"

  for (;;) {
    const runList = collectRuns(directory, sessionID)
    if (!runList.length) {
      context.ui.toast.show({ title: "Crucible", message: "No designs in this worktree", variant: "info" })
      return
    }
    const cur = currentSlug(directory, sessionID)
    const efforts = sortEfforts(groupEfforts(runList), cur)
    const prefs = (visibility?.[directory] || {}) as Visibility
    const shown = new Map(efforts.map((effort) => [effort.root, isVisible(effort, cur, prefs)]))
    const hidden = efforts.filter((effort) => !shown.get(effort.root)).length
    const current = currentEffort(efforts, cur)?.root
    const options: Array<{ title: string; value: string; description: string; footer?: string; category: string }> = efforts.map((effort) => {
      const visible = shown.get(effort.root) === true
      const subs = subsystemCounts(effort)
      return {
        title: `${visible ? "●" : "○"} ${effort.root}`,
        value: effort.root,
        description: `${summary(effortLead(effort), "·").head}${subs.total ? ` · ${subs.live}/${subs.total} subs live` : ""}`,
        footer: visible ? undefined : "hidden — design files kept",
        category: effort.root === current && visible ? "Current" : visible ? "Shown" : "Hidden",
      }
    })
    if (hidden) {
      options.push({
        title: "Show all hidden designs",
        value: SHOW_ALL,
        description: `${hidden} hidden · design files stay on disk`,
        category: "Actions",
      })
    }

    let choice: string | undefined
    try {
      choice = await context.ui.dialog.select({
        title: "Crucible designs",
        placeholder: "Show or hide in the sidebar — design files stay on disk",
        options,
        current,
      })
    } catch {
      return
    }
    if (!choice) return

    try {
      if (choice === SHOW_ALL) {
        await save((draft) => {
          const own = draft[directory] || (draft[directory] = {})
          for (const effort of efforts) if (!shown.get(effort.root)) own[effort.root] = "show"
        })
        continue
      }
      const visible = shown.get(choice)
      if (visible === undefined) continue
      const next = visible ? "hide" : "show"
      await save((draft) => {
        const own = draft[directory] || (draft[directory] = {})
        own[choice] = next
      })
      context.ui.toast.show({
        title: "Crucible",
        message: `${next === "hide" ? "Hidden" : "Shown"} ${choice} · design files kept`,
        duration: 2000,
      })
    } catch {
      return
    }
  }
}

// Every server notice for this worktree becomes a toast. V2 has no server-side toast API,
// so the server appends notices to a JSONL file and this tails it: a byte-offset tail, so only
// what was appended since the last look is read, however long the file grows.
function watchNotifications(context: any) {
  const file = notificationsFile()
  const directory = context.location?.directory
  const show = (line: string) => {
    let notice: any
    try {
      notice = JSON.parse(line)
    } catch {
      return
    }
    if (directory && notice?.dir && notice.dir !== directory) return
    context.ui.toast.show({ title: "Crucible", message: String(notice?.message || ""), variant: notice?.variant || "info", duration: 6000 })
  }
  // The bytes of a file from an offset to its end (to its end at the time of the call).
  const readFrom = (name: string, from: number, to?: number): Buffer => {
    try {
      const fd = openSync(name, "r")
      try {
        const end = to ?? Number(fstatSync(fd).size)
        if (end <= from) return Buffer.alloc(0)
        const chunk = Buffer.alloc(end - from)
        return chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, from))
      } finally {
        closeSync(fd)
      }
    } catch {
      return Buffer.alloc(0)
    }
  }
  // The inode of the file being tailed, or null before any file has been seen: the first file to
  // appear is not a rotation, even when an earlier one was left behind as .1.
  let ino: number | null = null
  let offset = 0
  // An unfinished trailing line, kept as bytes so a character split across reads is not corrupted.
  let pending = Buffer.alloc(0)
  let first = true
  const consume = (buffer: Buffer) => {
    pending = Buffer.concat([pending, buffer])
    const end = pending.lastIndexOf(0x0a)
    if (end < 0) return
    const complete = pending.subarray(0, end).toString("utf8")
    pending = pending.subarray(end + 1)
    for (const line of complete.split("\n")) if (line) show(line)
  }
  const tick = () => {
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(file)
    } catch {
      // No notice file yet. When it appears it starts empty, so it is read from its start.
      if (first) {
        first = false
        offset = 0
      }
      return
    }
    // The first look at an existing file establishes the baseline without replaying history.
    if (first) {
      first = false
      ino = st.ino
      offset = st.size
      return
    }
    if (ino !== null && st.ino !== ino) {
      // Rotated: the server renamed the full file to .1 and started anew. What the old file still
      // held beyond the last read is shown first, then the new file is read from its start.
      try {
        consume(readFrom(`${file}.1`, offset, statSync(`${file}.1`).size))
      } catch {
        // the rotated file is already gone
      }
      ino = st.ino
      offset = 0
      pending = Buffer.alloc(0)
    }
    if (st.size < offset) {
      offset = 0
      pending = Buffer.alloc(0)
    }
    if (st.size === offset) return
    const buffer = readFrom(file, offset, st.size)
    offset = st.size
    consume(buffer)
  }
  const timer = setInterval(tick, POLL_MS)
  tick()
  return () => clearInterval(timer)
}

const plugin = {
  id: "opencode-crucible.tui",
  setup(context: Plugin.Context) {
    const disposers: Array<() => void> = []
    // Durable TUI-only state, keyed by worktree. Design files are never touched.
    let visibility: any = {}
    let saveVisibility: ((mutation: (draft: any) => void) => Promise<void>) | undefined
    try {
      if (context.storage?.store) {
        const [store, save] = context.storage.store<Record<string, Visibility>>("crucible.visibility", { initial: {} })
        visibility = store
        saveVisibility = save
      }
    } catch {
      // no durable storage: the sidebar still works with automatic visibility
    }
    try {
      // The host's slot type names the DOM Element; OpenTUI's own element type is what a Solid
    // render returns here (see the matching cast in the keymap slot below).
    disposers.push(
      context.ui.slot({ append: "sidebar.content", render: ({ sessionID }) => Sidebar(context, sessionID, visibility) as unknown as Element }),
    )
    } catch {
      // sidebar is best-effort; never break the TUI
    }
    if (saveVisibility) {
      const save = saveVisibility
      try {
        // keymap.layer needs a Solid component owner, so the layer lives in an app slot.
        disposers.push(
          context.ui.slot({
            append: "app",
            render: () => {
              context.keymap.layer(() => ({
                mode: "global",
                commands: [
                  {
                    id: "crucible.designs",
                    title: "Crucible designs",
                    description: "Show or hide designs in the sidebar (design files are kept)",
                    group: "Crucible",
                    palette: true,
                    slash: { name: "crucible" },
                    run: () => {
                      void manageDesigns(context, visibility, save).catch((error) => {
                        context.ui.toast.show({ title: "Crucible", message: String(error?.message || error), variant: "error", duration: 4000 })
                      })
                    },
                  },
                ],
              }))
              return null as any
            },
          }),
        )
      } catch {
        // command registration is best-effort
      }
    }
    const stopNotices = watchNotifications(context)
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
        }
      }
      stopNotices()
    }
  },
}

export default plugin
