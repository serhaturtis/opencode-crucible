import { test, expect, afterAll } from "bun:test"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import { dirname, join } from "node:path"
import { renameSync } from "node:fs"

// The TUI plugin runs under plain Bun too (its only runtime deps are the Solid host libraries), so
// its file handling can be exercised for real; only the rendering is left out.
process.env.CRUCIBLE_TUI_POLL_MS = "15"
// One private temporary root for this file, removed at the end (see scale.e2e.test.ts).
const systemTmp = os.tmpdir()
const tmpRoot = await fs.mkdtemp(join(systemTmp, "crucible-tui-tests-"))
process.env.TMPDIR = tmpRoot
const dataHome = await fs.mkdtemp(join(os.tmpdir(), "crucible-tui-data-"))
process.env.XDG_DATA_HOME = dataHome
afterAll(async () => {
  process.env.TMPDIR = systemTmp
  await fs.rm(tmpRoot, { recursive: true, force: true })
})
const tuiModule = await import("../src/tui")
const tui = tuiModule.default

const notices = join(dataHome, "opencode-crucible", "notifications.jsonl")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
// Wait for the notices the poll delivers, rather than a fixed time on a busy machine.
async function waitFor(condition: () => boolean, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > until) throw new Error(`waitFor: not met within ${timeoutMs} ms`)
    await sleep(10)
  }
}
const line = (message: string, dir = "/wt") => JSON.stringify({ at: "t", dir, message, variant: "info" }) + "\n"

async function startTui() {
  const toasts: string[] = []
  const dispose = await tui.setup({
    location: { directory: "/wt" },
    storage: { store: () => [{}, async () => {}] },
    ui: { slot: () => () => {}, toast: { show: (t: any) => toasts.push(String(t.message)) }, dialog: {} },
    keymap: { layer: () => () => {} },
  } as any)
  // The first look establishes the baseline without replaying history.
  await sleep(40)
  return { toasts, dispose }
}

test("the TUI tails notices by offset, not by re-reading the file", async () => {
  await fs.mkdir(join(dataHome, "opencode-crucible"), { recursive: true })
  await fs.writeFile(notices, line("old"))
  const { toasts, dispose } = await startTui()
  try {
    expect(toasts).toEqual([]) // history is not replayed
    await fs.appendFile(notices, line("one") + line("two", "/elsewhere") + '{"message":"thr')
    // Only this worktree's notices; an unfinished line waits for the rest of it.
    await waitFor(() => toasts.length >= 1)
    await sleep(40) // a partial line must not be shown yet
    expect(toasts).toEqual(["one"])
    await fs.appendFile(notices, 'ee"}\n' + line("four"))
    await waitFor(() => toasts.length >= 3)
    expect(toasts).toEqual(["one", "three", "four"])
  } finally {
    await dispose?.()
  }
}, 30_000)


test("a rotated notice file is read from its start", async () => {
  await fs.mkdir(join(dataHome, "opencode-crucible"), { recursive: true })
  await fs.writeFile(notices, line("old"))
  const { toasts, dispose } = await startTui()
  try {
    await fs.rename(notices, notices + ".1")
    await fs.writeFile(notices, line("after rotation"))
    await waitFor(() => toasts.length >= 1)
    expect(toasts).toEqual(["after rotation"])
  } finally {
    await dispose?.()
  }
}, 30_000)


test("a state file rewritten with the same size is never served stale", async () => {
  const { readJsonCached } = tuiModule
  const file = join(dataHome, "cache-probe.json")
  // The server writes atomically: a temp file renamed over the old one. The old inode number is
  // freed and handed straight back, so two same-size saves within one kernel tick share inode,
  // size and timestamp; only the file's last bytes tell them apart.
  const write = async (round: number) => {
    const body = JSON.stringify({ round, pad: "x".repeat(400), updated_at: new Date().toISOString() })
    await fs.writeFile(`${file}.tmp`, body)
    renameSync(`${file}.tmp`, file)
  }
  let stale = 0
  for (let round = 1; round <= 400; round++) {
    await write(round)
    if (readJsonCached(file)?.round !== round) stale++
  }
  expect(stale).toBe(0)
}, 30_000)


test("a notice file created after the TUI started is read from its start", async () => {
  await fs.rm(notices, { force: true })
  const { toasts, dispose } = await startTui()
  try {
    await fs.mkdir(dirname(notices), { recursive: true })
    await fs.appendFile(notices, line("first ever"))
    await waitFor(() => toasts.length >= 1)
    expect(toasts).toEqual(["first ever"])
  } finally {
    await dispose?.()
  }
}, 30_000)


test("a notice written just before a rotation is still shown", async () => {
  await fs.writeFile(notices, line("old"))
  const { toasts, dispose } = await startTui()
  try {
    // The server rotates by renaming the full file to .1 and starting a new one.
    await fs.appendFile(notices, line("last before rotation"))
    renameSync(notices, `${notices}.1`)
    await fs.writeFile(notices, line("first after rotation"))
    await waitFor(() => toasts.length >= 2)
    expect(toasts).toEqual(["last before rotation", "first after rotation"])
  } finally {
    await dispose?.()
  }
}, 30_000)

