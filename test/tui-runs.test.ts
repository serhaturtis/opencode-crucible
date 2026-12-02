import { describe, expect, test } from "bun:test"
import {
  commonPrefix,
  currentEffort,
  damagedRun,
  displayName,
  labelsFor,
  sidebarLines,
  summary,
  type SidebarData,
  effortLead,
  groupEfforts,
  inactivityWindow,
  isTerminal,
  isVisible,
  needsYou,
  partitionEfforts,
  shortName,
  sortEfforts,
  subsystemCounts,
  type Run,
} from "../src/tui-runs"

function run(slug: string, phase: string, parent: string | null = null, extra: Record<string, any> = {}, mtime = 0): Run {
  return { slug, state: { slug, phase, parent_slug: parent, ...extra }, mtime }
}

describe("crucible tui run grouping", () => {
  test("groups a decomposition under its root with the root first", () => {
    const efforts = groupEfforts([
      run("sys", "converged", null, {}, 1),
      run("sys--b", "designing", "sys", {}, 30),
      run("sys--a", "converged", "sys", {}, 20),
    ])
    expect(efforts).toHaveLength(1)
    expect(efforts[0].root).toBe("sys")
    expect(efforts[0].runs.map((r) => r.slug)).toEqual(["sys", "sys--b", "sys--a"])
    expect(efforts[0].rootRun?.slug).toBe("sys")
    expect(shortName(efforts[0], "sys--b")).toBe("b")
  })

  test("groups an orphan child under the parent slug it names", () => {
    const efforts = groupEfforts([run("root--child", "designing", "root")])
    expect(efforts[0].root).toBe("root")
    expect(efforts[0].rootRun).toBeUndefined()
  })

  test("auto-hides settled designs but shows live work, current runs, and attention", () => {
    const settled = groupEfforts([run("old", "converged")])[0]
    expect(isVisible(settled, null, {})).toBe(false)
    expect(isVisible(settled, "old", {})).toBe(true)

    const liveChild = groupEfforts([run("root", "converged"), run("root--child", "designing", "root")])[0]
    expect(isVisible(liveChild, null, {})).toBe(true)

    const attention = groupEfforts([run("paused", "designing", null, {
      escalations: [{ status: "pending_user_ratification", notified: true }],
    })])[0]
    expect(needsYou(attention.runs[0].state)).toBe(true)
    expect(isVisible(attention, null, {})).toBe(true)

    const undelivered = groupEfforts([run("undelivered", "converged", null, {
      escalations: [{ status: "pending_user_ratification", notified: false }],
    })])[0]
    expect(isVisible(undelivered, null, {})).toBe(true)
  })

  test("an escalation that was not delivered is not a needs-you run", () => {
    const undelivered = groupEfforts([run("pending", "designing", null, {
      escalations: [{ status: "pending_user_ratification", notified: false }],
    })])[0]
    expect(needsYou(undelivered.runs[0].state)).toBe(false)
  })

  test("an explicit show or hide always wins", () => {
    const settled = groupEfforts([run("old", "converged")])[0]
    expect(isVisible(settled, null, { old: "show" })).toBe(true)

    const live = groupEfforts([run("active", "designing")])[0]
    expect(isVisible(live, "active", { active: "hide" })).toBe(false)
  })

  test("sorts the current effort first, then attention, and counts the hidden rest", () => {
    const efforts = groupEfforts([
      run("old", "converged", null, {}, 100),
      run("attention", "designing", null, { escalations: [{ status: "pending_user_ratification", notified: true }] }, 50),
      run("current", "designing", null, {}, 10),
    ])
    expect(sortEfforts(efforts, "current").map((e) => e.root)).toEqual(["current", "attention", "old"])

    const { visible, hidden } = partitionEfforts(efforts, "current", { old: "hide" })
    expect(visible.map((e) => e.root)).toEqual(["current", "attention"])
    expect(hidden).toBe(1)
    expect(currentEffort(efforts, "current")?.root).toBe("current")
  })

  test("uses the dispatch's active inactivity window before the run fallback", () => {
    expect(inactivityWindow({ dispatch: { watchdog_ms: 1_800_000 } }, 600_000)).toBe(1_800_000)
    expect(inactivityWindow({ watchdog_ms: 90_000 }, 600_000)).toBe(90_000)
    expect(inactivityWindow({}, 600_000)).toBe(600_000)
    expect(inactivityWindow(undefined, 600_000)).toBe(600_000)
  })

  test("counts declared subsystems before their state files exist", () => {
    const effort = groupEfforts([
      run("root", "designing", null, { subsystems: [{ name: "a" }, { name: "b" }, { name: "c" }] }),
      run("root--a", "designing", "root"),
      run("root--b", "converged", "root"),
    ])[0]
    expect(subsystemCounts(effort)).toEqual({ total: 3, live: 1 })
  })

  test("displayName keeps narrow sidebar labels readable", () => {
    const strip = commonPrefix(["payments-hub-v0-1", "payments-hub-intake-v0-1", "payments-hub-ledger-v0-1"])
    expect(strip).toBe("payments-hub-")
    expect(displayName("payments-hub-intake-v0-1", strip)).toBe("intake")
    expect(displayName("payments-hub-ledger-v0-1", strip)).toBe("ledger")
    expect(displayName("payments-hub-v0-1", strip)).toBe("payments-hub") // the bare versioned root keeps its name
    expect(displayName("payments-hub-audit-v0-1--emission", strip)).toBe("emission")
    expect(displayName("bank", strip)).toBe("bank")
  })

  test("nothing is stripped from a design that shares no prefix with its neighbors", () => {
    expect(commonPrefix(["bank"])).toBe("")
    expect(commonPrefix(["bank-api", "bank-web"])).toBe("bank-")
    expect(commonPrefix(["alpha", "alpine"])).toBe("")
    expect(displayName("payments-hub-intake-v0-1")).toBe("payments-hub-intake")
    expect(displayName("bank-api", "bank-")).toBe("api")
  })

  test("effortLead prefers the attention run, then live work, then the root", () => {
    const effort = groupEfforts([
      run("root", "converged"),
      run("root--live", "designing", "root"),
      run("root--need", "converged", "root", { escalations: [{ status: "pending_user_ratification", notified: true }] }),
    ])[0]
    expect(effortLead(effort).slug).toBe("root--need")
  })

  test("an undelivered question still leads its effort and ranks above settled work", () => {
    const effort = groupEfforts([
      run("root", "converged"),
      run("root--pending", "converged", "root", { escalations: [{ status: "pending_user_ratification", notified: false }] }),
      run("root--live", "designing", "root"),
    ])[0]
    expect(effortLead(effort).slug).toBe("root--pending")
    const efforts = groupEfforts([
      run("old", "converged", null, {}, 100),
      run("pending", "converged", null, { escalations: [{ status: "pending_user_ratification", notified: false }] }, 50),
    ])
    expect(sortEfforts(efforts, null).map((e) => e.root)).toEqual(["pending", "old"])
  })
})

// The sidebar's text is a pure function of what it shows; OpenTUI needs a renderer, so this is
// where what the user reads is checked.
describe("crucible sidebar text", () => {
  const RULE = "─".repeat(32)
  const NOW = Date.parse("2026-12-01T12:00:00Z")
  const AGO = (ms: number) => new Date(NOW - ms).toISOString()
  const fresh = { started_at: AGO(60_000), last_activity_at: AGO(30_000), watchdog_ms: 600_000 }
  const panel = (runs: Run[], cur: string | null = null, hidden = 0, frame = "⠋"): string[] => {
    const efforts = groupEfforts(runs)
    const { visible } = partitionEfforts(efforts, cur, {})
    const d: SidebarData = {
      cur,
      currentRoot: currentEffort(efforts, cur)?.root ?? null,
      efforts: sortEfforts(visible, cur),
      hidden,
      // as the component computes it: over every effort, shown or not
      prefix: commonPrefix(efforts.map((effort) => effort.root)),
    }
    return sidebarLines(d, frame, NOW)
  }

  test("a live run shows its agent, round budget, open and gating findings, and the last score", () => {
    const lines = panel(
      [
        run("payments-hub", "falsifying", null, {
          design_revision: "v3",
          round: 2,
          budgets: { mode: "fast", max_rounds: 3 },
          dispatch: { role: "falsifier", round: 2, retries: 1, ...fresh },
          open_findings: [
            { id: "F-001", severity: "major", status: "binding" },
            { id: "F-002", severity: "minor", status: "plausible" },
            { id: "F-003", severity: "blocker", status: "resolved" },
          ],
          history: [{ round: 1, score: 70 }],
        }),
      ],
      "payments-hub",
    )
    expect(lines).toEqual([RULE, "└─ ▸ payments-hub", "   falsifying · falsifier (retry 1) · r2", "   fast · round 2/3 · 2 open · 1 gate", RULE, "/crucible"])
  })

  test("a turn silent past its inactivity window reads as stalled; the larger tool window is honored", () => {
    const stalled = run("payments-hub", "designing", null, { dispatch: { role: "architect", ...fresh, last_activity_at: AGO(20 * 60_000) } })
    expect(panel([stalled], "payments-hub")).toContain("   designing · architect stalled")
    const toolRunning = { ...stalled, state: { ...stalled.state, round: 1, dispatch: { role: "architect", round: 1, ...fresh, last_activity_at: AGO(20 * 60_000), watchdog_ms: 30 * 60_000 } } }
    expect(panel([toolRunning], "payments-hub")).toContain("   designing · architect · r1")
  })

  test("a design that needs the user is flagged and stays visible once settled", () => {
    const needs = run("payments-hub", "converged", null, { round: 3, design_revision: "v4", escalations: [{ status: "pending_user_ratification", notified: true }] })
    const lines = panel([needs])
    expect(lines[1]).toBe("└─ ! payments-hub")
    expect(lines[2]).toBe("   converged")
    expect(summary(needs, "·", NOW)).toMatchObject({ head: "■ converged · r3 · v4 · NEEDS YOU" })
  })

  test("a decomposition is a tree with a live count", () => {
    const lines = panel(
      [
        run("payments-hub", "designing", null, { subsystems: [{ name: "ledger" }, { name: "intake" }, { name: "audit" }] }),
        run("payments-hub--ledger", "designing", "payments-hub", { dispatch: { role: "architect", ...fresh } }),
        run("payments-hub--intake", "converged", "payments-hub"),
      ],
      "payments-hub--ledger",
    )
    expect(lines[1]).toBe("└─ ▸ payments-hub › ledger · 1/3 live")
    expect(lines).toContain("   ├─ ▸ ledger · working")
    expect(lines).toContain("   └─ intake · done")
  })

  test("live designs that share a prefix are told apart by what distinguishes them; a settled one is hidden", () => {
    const live = panel([run("payments-hub-ledger-v0-1", "designing"), run("payments-hub-intake-v0-1", "designing")])
    expect(live).toEqual([RULE, "├─ ledger", "│  designing · waiting", RULE, "└─ intake", "   designing · waiting", RULE, "/crucible"])
    // Not the current design and settled: hidden by default (the manager can bring it back).
    const settled = groupEfforts([run("payments-hub-ledger-v0-1", "converged"), run("payments-hub-intake-v0-1", "designing")])
    expect(partitionEfforts(settled, null, {})).toMatchObject({ hidden: 1 })
  })

  test("nothing to show, hidden designs, and a state file with nothing in it", () => {
    expect(panel([])).toEqual([RULE, "  no active designs", RULE, "/crucible"])
    expect(panel([], null, 2).at(-1)).toBe("/crucible · 2 hidden")
    const broken = panel([{ slug: "broken", state: {}, mtime: 0 }], "broken")
    expect(broken.slice(1, 4)).toEqual(["└─ ▸ broken", "   ? · waiting", "   ? · round ?/?"]) // a missing round reads "?", as summary() does
  })

  test("labels stay distinguishable: versions are dropped only where that leaves them unique", () => {
    const show = (slugs: string[]) => [...labelsFor(slugs, commonPrefix(slugs)).values()]
    expect(show(["shop-v0-1", "shop-v1-0"])).toEqual(["shop-v0-1", "shop-v1-0"]) // two versions of one design
    expect(show(["app-a-v0-1", "app-b-v0-1", "app-v0-1"])).toEqual(["a", "b", "app"]) // unique after stripping
    expect(labelsFor(["root--auth-v1", "root--auth-v2", "root--billing"]).get("root--auth-v1")).toBe("auth-v1") // versioned subsystems
    expect(labelsFor(["root--auth-v1", "root--auth-v2", "root--billing"]).get("root--billing")).toBe("billing")
  })

  test("the shared prefix comes from the data, so hiding a design does not re-label the others", () => {
    const runs = [run("app-a-v0-1", "designing"), run("app-b-v0-1", "designing")]
    const strip = commonPrefix(runs.map((r) => r.slug))
    const lines = sidebarLines({ cur: null, currentRoot: null, efforts: groupEfforts(runs), hidden: 0, prefix: strip }, "·", NOW)
    expect(lines[1]).toBe("├─ a")
    expect(lines[4]).toBe("└─ b")
  })
})

describe("a run whose state file cannot be read", () => {
  test("is shown as damaged, counts as live, and leads its effort", () => {
    // It used to be dropped from the sidebar, and from every listing, the moment it was read.
    const hurt = damagedRun("hurt", 5)
    expect(isTerminal(hurt)).toBe(false)
    const effort = groupEfforts([hurt])[0]
    expect(isVisible(effort, null, {})).toBe(true)
    expect(effortLead(effort)).toBe(hurt)
    expect(summary(hurt, "")).toEqual({ head: "✗ damaged", detail: "state file unreadable · design files intact" })
  })
})
