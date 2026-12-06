import { test, expect, afterAll } from "bun:test"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { createHash } from "node:crypto"

// End-to-end plugin tests with a fake V2 plugin context and a temp worktree (no opencode, no live agents).
// Everything a test or the plugin writes outside the worktrees goes under one private temporary
// root, removed at the end: the plugin's data directory, and its per-run scratch directories, which
// otherwise stayed behind in the shared temp directory after every run of the suite.
const systemTmp = os.tmpdir()
const tmpRoot = await fs.mkdtemp(path.join(systemTmp, "crucible-tests-"))
process.env.TMPDIR = tmpRoot
const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), "crucible-data-"))
process.env.XDG_DATA_HOME = dataHome
afterAll(async () => {
  // Put the system directory back: other test files run in this process afterwards.
  process.env.TMPDIR = systemTmp
  await fs.rm(tmpRoot, { recursive: true, force: true })
})

const serverModule = await import("../src/server")
const plugin = serverModule.default
const { shellOriginals, shellRuns } = await import("../src/server/state")
const { drainEvents } = await import("../src/events")

test("the server module default-exports the V2 plugin", () => {
  expect(Object.keys(serverModule)).toEqual(["default"])
  expect(plugin.id).toBe("opencode-crucible")
  expect(typeof plugin.setup).toBe("function")
})

// The fake context: session calls throw on failure, as the V2 context does.
function makeClient(opts: { promptError?: (args: any) => any; status?: () => any; sessionTitle?: string; createdDirectory?: string } = {}) {
  let n = 0
  // Session ids unique across every fake host in the process: the plugin keeps a little state keyed
  // by session id (a compaction timestamp), and ids that repeat between tests leak across runs.
  const tag = Math.random().toString(36).slice(2, 8)
  const ids: string[] = []
  const prompts: any[] = []
  const aborts: any[] = []
  const creates: any[] = []
  const updates: any[] = []
  const rejects: any[] = []
  const switches: any[] = []
  const session: any = {
    async get(args: any) {
      return { id: args.sessionID, agent: "build", ...(opts.sessionTitle ? { title: opts.sessionTitle } : {}), ...(opts.createdDirectory ? { directory: opts.createdDirectory } : {}) }
    },
    async create(args: any) {
      creates.push(args)
      const id = `ses_${tag}_${++n}`
      ids.push(id)
      return { id }
    },
    async prompt(args: any) {
      prompts.push(args)
      const error = opts.promptError?.(args)
      if (error) throw error
      return { id: "inbox" }
    },
    async update(args: any) {
      updates.push(args)
      return undefined
    },
    async switchAgent(args: any) {
      switches.push(args)
      return undefined
    },
    async switchModel() {
      return undefined
    },
    async interrupt(args: any) {
      aborts.push(args)
      return undefined
    },
    async active() {
      return opts.status ? opts.status!() : {}
    },
  }
  return {
    prompts,
    aborts,
    creates,
    updates,
    rejects,
    switches,
    ids,
    session,
    permission: {
      async reply(args: any) {
        rejects.push(args)
        return undefined
      },
    },
  }
}

async function readState(dir: string, slug: string) {
  return JSON.parse(await fs.readFile(path.join(dir, "docs", "design", slug, ".crucible", "state.json"), "utf8"))
}
async function writeState(dir: string, slug: string, state: any) {
  await fs.writeFile(path.join(dir, "docs", "design", slug, ".crucible", "state.json"), JSON.stringify(state, null, 2))
}

const fullCov = {
  dimensions: ["requirements", "security", "scale", "cost", "operability", "failure", "data", "evolvability"],
  examined: ["requirements", "security", "scale", "cost", "operability", "failure", "data", "evolvability"],
  gaps: [],
}
const cleanVerdict = (round: number, coverage: any) =>
  JSON.stringify({ round, verdict: "accepted", findings: [], coverage, no_new_falsifiable_claim: true })
const findingsVerdict = (round: number, ids: string[]) =>
  JSON.stringify({
    round,
    verdict: "changes_required",
    findings: ids.map((id) => ({
      id,
      severity: "major",
      category: "security",
      claim: "c",
      counterexample: "x",
      evidence: { class: "authoritative", verification: "verified" },
      requirement_ids: ["R-001"],
      artifact_ref: "03-architecture.md#x",
      action: "open",
    })),
    coverage: fullCov,
    no_new_falsifiable_claim: false,
  })

// An Architect that answers without resolving: a rebuttal with no evidence leaves each gating
// finding open (and held for the user). A gating finding can no longer simply be left unanswered.
const openRebuttals = (round: number, ids: string[], design_revision?: string) =>
  JSON.stringify({
    round,
    ...(design_revision ? { design_revision } : {}),
    responses: ids.map((id) => ({ finding_id: id, disposition: "rebut", refutation_evidence: { class: "belief", detail: "no" } })),
  })
// Coverage that examined one dimension so far: the board is not clean until every one is examined.
const partialCov = { dimensions: [...fullCov.dimensions], examined: ["requirements"], gaps: [] }

// A fake V2 plugin context: captures the registrations the plugin makes and feeds events.
function makeContext(client: any, options: any, dir: string) {
  const tools: Record<string, any> = {}
  const toolHooks: Record<string, any> = {}
  const permissionHooks: Record<string, any> = {}
  const sessionHooks: Record<string, any> = {}
  const agents: Record<string, any> = {}
  const commands: Record<string, any> = {}
  const events: any[] = []
  const pending: Array<(r: IteratorResult<any>) => void> = []
  const stream = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          const value = events.shift()
          if (value !== undefined) return Promise.resolve<IteratorResult<any>>({ value, done: false })
          return new Promise<IteratorResult<any>>((resolve) => pending.push(resolve))
        },
        return: async () => ({ value: undefined, done: true }) as IteratorResult<any>,
      }
    },
  }
  let lastStamp = 0
  const pushEvent = (event: any) => {
    // Every host event carries its creation time; the handlers read it to tell a late report from
    // the turn in flight, and a repeated delivery from a new one. Stamps never repeat (a test may
    // set one to place an event in time, or to repeat a delivery on purpose).
    lastStamp = event.created == null ? Math.max(Date.now(), lastStamp + 1) : lastStamp
    const stamped = { created: lastStamp, ...event }
    const resolve = pending.shift()
    if (resolve) resolve({ value: stamped, done: false })
    else events.push(stamped)
  }
  const editor = (): any => ({
    list: () => [],
    get: () => undefined,
    update: () => {},
    remove: () => {},
    namespace: () => {},
    add: () => {},
  })
  const registration = { dispose: async () => {} }
  const session: any = Object.assign(client.session, {
    hook: async (name: string, callback: any) => {
      sessionHooks[name] = callback
      return registration
    },
  })
  const permission: any = Object.assign(client.permission, {
    hook: async (name: string, callback: any) => {
      permissionHooks[name] = callback
      return registration
    },
  })
  const ctx: any = {
    options,
    location: { directory: dir },
    session,
    permission,
    event: { subscribe: () => stream },
    tool: {
      transform: async (callback: any) => {
        const draft = editor()
        draft.add = (tool: any) => {
          tools[tool.name] = tool
        }
        callback(draft)
        return registration
      },
      hook: async (name: string, callback: any) => {
        toolHooks[name] = callback
        return registration
      },
    },
    agent: {
      transform: async (callback: any) => {
        const draft: any = editor()
        draft.list = () => Object.values(agents)
        draft.get = (id: string) => agents[id]
        draft.update = (id: string, update: any) => {
          if (!agents[id]) agents[id] = { id, name: id, permissions: [] }
          update(agents[id])
        }
        draft.remove = (id: string) => {
          delete agents[id]
        }
        callback(draft)
        return registration
      },
    },
    command: {
      transform: async (callback: any) => {
        const draft: any = editor()
        draft.add = (command: any) => {
          commands[command.name] = command
        }
        callback(draft)
        return registration
      },
    },
  }
  return { ctx, tools, toolHooks, permissionHooks, sessionHooks, agents, commands, pushEvent }
}

async function harness(options: any = {}, clientOpts: any = {}, at?: string) {
  const dir = at ?? (await fs.mkdtemp(path.join(os.tmpdir(), "crucible-work-")))
  const client = makeClient(clientOpts)
  const fake = makeContext(client, options, dir)
  const cleanup = await plugin.setup(fake.ctx)
  const ctx = { sessionID: `ses_${Math.random().toString(36).slice(2)}`, agent: "build", messageID: "m", id: "call" }
  // The stand-in Architect leaves a design document behind, as a real one would: findings cite it.
  // It is empty, so it adds nothing to the spec-size budget.
  const standInDesign = async (sessionID: string, slugArg?: string) => {
    try {
      const reg = JSON.parse(await fs.readFile(path.join(dataHome, "opencode-crucible", "sessions.json"), "utf8"))
      const slug = slugArg || reg?.[sessionID]?.current
      if (!slug) return
      const roots = [path.join(dir, "docs", "design"), ...(await fs.readdir(dir)).map((n: string) => path.join(dir, n, "docs", "design"))]
      const runDir = roots.map((root) => path.join(root, slug)).find((p) => existsSync(path.join(p, ".crucible")))
      if (!runDir) return
      await fs.writeFile(path.join(runDir, "03-architecture.md"), "", { flag: "wx" }).catch(() => {})
    } catch {
      // nothing to write when the run cannot be located
    }
  }
  // The host decodes tool input and passes the result content to the model; tests read the content.
  // With CRUCIBLE_DEBUG=1 a refused call prints its reason, which otherwise only the agent would see.
  const show = (name: string, result: string) => {
    if (process.env.CRUCIBLE_DEBUG) {
      try {
        const parsed = JSON.parse(result)
        if (parsed?.ok === false) console.error(`  [refused] ${name}: ${parsed.error}${parsed.problems?.length > 1 ? `\n${parsed.problems.slice(1).map((p: string) => `             ${p}`).join("\n")}` : ""}`)
      } catch {
        // not a JSON tool result (e.g. the protocol text)
      }
    }
    return result
  }
  const call = async (name: string, args: any) => {
    if (name === "design_respond") await standInDesign(ctx.sessionID, args?.slug)
    return show(name, (await fake.tools[name].execute(args, ctx)).content)
  }
  // Call a tool as another session (e.g. a dispatched child agent).
  const callAs =
    (sessionID: string) =>
    async (name: string, args: any) => {
      if (name === "design_respond") await standInDesign(sessionID, args?.slug)
      return show(name, (await fake.tools[name].execute(args, { ...ctx, sessionID })).content)
    }
  // Deliver a bus event and wait until the plugin has handled it.
  const emit = async (event: any) => {
    fake.pushEvent(event)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await drainEvents()
  }
  const hooks = {
    dispose: cleanup,
    toolBefore: fake.toolHooks["execute.before"],
    toolAfter: fake.toolHooks["execute.after"],
    permissionEvaluate: fake.permissionHooks["evaluate"],
    compaction: fake.sessionHooks["compaction"],
    agents: fake.agents,
    commands: fake.commands,
    tools: fake.tools,
  }
  const j = (s: string) => JSON.parse(s)
  // pushEvent queues a bus event without waiting for it, so several can arrive in one batch.
  return { dir, client, hooks, ctx, call, callAs, emit, j, pushEvent: fake.pushEvent }
}

test("the V2 setup registers agents, the referee command, direct tools, and the compaction hook", async () => {
  const { dir, client, hooks, call, ctx } = await harness()
  try {
    // Agents: the plugin owns prompt and mode; they are subagents.
    expect(hooks.agents.architect.mode).toBe("subagent")
    expect(hooks.agents.architect.system).toContain("Crucible Architect")
    expect(hooks.agents.falsifier.system).toContain("Crucible Falsifier")

    // Tools: registered as direct (not code-mode) tools with JSON Schema input.
    expect(Object.keys(hooks.tools)).toContain("design_start")
    expect(hooks.tools.design_protocol.options).toEqual({ codemode: false })
    expect(hooks.tools.design_start.input.type).toBe("object")
    expect(hooks.tools.design_start.input.properties.system.type).toBe("string")

    // The /crucible command submits the Referee prompt under the build agent.
    expect(hooks.commands.crucible).toBeTruthy()
    await hooks.commands.crucible.execute({ sessionID: ctx.sessionID, prompt: { text: "list" }, delivery: "steer" })
    const ref = client.prompts.find((p: any) => p.sessionID === ctx.sessionID)
    expect(ref.text).toContain("You are the Crucible Referee")
    expect(ref.text).toContain("Arguments:\n\nlist")
    expect(client.switches.length).toBe(0) // the fake session already runs build

    // The compaction hook keeps the run state in the summary prompt.
    await readyRun(call, "cmp")
    await call("design_dispatch", { slug: "cmp" })
    const child = (await readState(dir, "cmp")).dispatch.child_session_id
    const system: any[] = []
    await hooks.compaction({ sessionID: child, system })
    expect(system.length).toBe(1)
    expect(system[0].text).toContain("Crucible run 'cmp'")
    expect(system[0].text).toContain("do not re-elicit")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_protocol returns the in-code protocol", async () => {
  const { dir, hooks, call } = await harness()
  try {
    const p = await call("design_protocol", {})
    expect(String(p)).toContain("Crucible Protocol")
    expect(String(p)).toContain("Validation ladder")
    expect(String(p).length).toBeGreaterThan(500)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("2-subsystem decompose: hold, create, pump, release, block", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    // --- root design round, then the pre-decomposition hold ---
    expect(j(await call("design_start", { system: "Bank", brief: "b", slug: "bank", mode: "fast", decompose: true })).ok).toBe(true)
    await call("design_add_requirement", { slug: "bank", text: "System req", priority: "must" })
    await call("design_confirm_requirements", { slug: "bank" })
    await call("design_respond", { slug: "bank", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "bank" })
    await call("design_submit_verdict", { slug: "bank", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "bank", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    expect((await readState(dir, "bank")).phase).toBe("awaiting_decomposition")

    // --- decompose into two subsystems (ledger depends on payments) ---
    const reqs = (ns: string) => [{ id: `${ns}-R-001`, text: "subsystem req", priority: "must", system_reqs: ["R-001"] }]
    const manifest = {
      system_slug: "bank",
      version: 1,
      subsystems: [
        { name: "payments", namespace: "PAY", title: "Payments", required: true, depends_on: [], domains: ["security", "data"], mode: "fast", requirements: reqs("PAY"), provides: ["POST /payments"], requires: [] },
        { name: "ledger", namespace: "LED", title: "Ledger", required: true, depends_on: ["payments"], domains: ["data"], mode: "fast", requirements: reqs("LED"), provides: ["LedgerClient.postEntry"], requires: ["POST /payments"] },
      ],
      // ledger consumes the contract payments provides.
      interfaces: [{ from: "payments", to: "ledger", contract: "POST /payments", system_reqs: ["R-001"] }],
      traceability: [{ system_req: "R-001", subsystems: ["payments", "ledger"], subsystem_reqs: ["PAY-R-001", "LED-R-001"] }],
    }
    const dep = j(await call("design_decompose", { slug: "bank", decomposition_json: JSON.stringify(manifest) }))
    expect(dep.ok).toBe(true)
    expect(dep.subsystems).toEqual(["bank--payments", "bank--ledger"])
    expect(dep.traceability_gaps).toEqual([])

    let root = await readState(dir, "bank")
    expect(root.children.length).toBe(2)
    expect(root.waiting_on.sort()).toEqual(["bank--ledger", "bank--payments"])
    const payA = await readState(dir, "bank--payments")
    const ledA = await readState(dir, "bank--ledger")
    expect(payA.namespace).toBe("PAY")
    expect(payA.effort).toBe("bank")
    expect(payA.phase).toBe("designing")
    expect(payA.dispatch).toBeTruthy() // pumped: dependency-free child started
    expect(ledA.dispatch).toBeFalsy() // held: depends_on payments

    // --- root rejects a subsystem via subsystem_ref, then clears on resolve ---
    await call("design_begin_round", { slug: "bank" })
    const blockVerdict = {
      round: 2,
      verdict: "changes_required",
      findings: [
        { id: "F-1", severity: "major", category: "security", claim: "interface mismatch", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x", subsystem_ref: "payments", action: "open" },
      ],
      coverage: fullCov,
      no_new_falsifiable_claim: false,
    }
    await call("design_submit_verdict", { slug: "bank", verdict_json: JSON.stringify(blockVerdict) })
    expect((await readState(dir, "bank--payments")).acceptance_blocked_by_parent).toBe("F-1")
    await call("design_respond", { slug: "bank", response_json: JSON.stringify({ round: 2, design_revision: "v3", responses: [{ finding_id: "F-1", disposition: "fix", rationale: "resolved" }] }) })
    // root's Architect cannot edit subsystem docs: fix does not resolve a subsystem-tagged finding
    expect((await readState(dir, "bank--payments")).acceptance_blocked_by_parent).toBe("F-1")
    // block lifts only when a later root verdict no longer raises F-1
    await call("design_begin_round", { slug: "bank" })
    await call("design_submit_verdict", { slug: "bank", verdict_json: cleanVerdict(3, fullCov) })
    await call("design_respond", { slug: "bank", response_json: JSON.stringify({ round: 3, design_revision: "v4", responses: [] }) })
    expect((await readState(dir, "bank--payments")).acceptance_blocked_by_parent).toBe(null)

    // --- drive payments to converged (two clean rounds) ---
    const childCov = { dimensions: ["security", "data"], examined: ["security", "data"], gaps: [] }
    await call("design_respond", { slug: "bank--payments", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "bank--payments" })
    await call("design_submit_verdict", { slug: "bank--payments", verdict_json: cleanVerdict(1, childCov) })
    await call("design_respond", { slug: "bank--payments", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    await call("design_begin_round", { slug: "bank--payments" })
    await call("design_submit_verdict", { slug: "bank--payments", verdict_json: cleanVerdict(2, childCov) })
    await call("design_respond", { slug: "bank--payments", response_json: JSON.stringify({ round: 2, design_revision: "v3", responses: [] }) })

    expect((await readState(dir, "bank--payments")).phase).toBe("converged")
    root = await readState(dir, "bank")
    expect(root.children.find((c: any) => c.slug === "bank--payments").phase).toBe("converged")
    expect((await readState(dir, "bank--ledger")).dispatch).toBeTruthy() // released once its dependency was accepted

    // --- a required child that terminates unaccepted blocks the root ---
    const ledC = await readState(dir, "bank--ledger")
    ledC.phase = "budget_stopped"
    await writeState(dir, "bank--ledger", ledC)
    await call("design_decompose", { slug: "bank", decomposition_json: JSON.stringify(manifest) }) // idempotent re-ingest refreshes children
    await call("design_dispatch", { slug: "bank" })
    expect((await readState(dir, "bank")).phase).toBe("blocked")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 15_000)

test("plain run is unchanged (backward compatible, no decomposition)", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    expect(j(await call("design_start", { system: "Small", brief: "b", slug: "small", mode: "fast" })).ok).toBe(true)
    await call("design_add_requirement", { slug: "small", text: "Only req", priority: "must" })
    await call("design_confirm_requirements", { slug: "small" })
    await call("design_respond", { slug: "small", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    // two clean rounds -> converged (k=2), no hold, no subsystems
    await call("design_begin_round", { slug: "small" })
    await call("design_submit_verdict", { slug: "small", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "small", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    expect((await readState(dir, "small")).phase).toBe("designing")
    await call("design_begin_round", { slug: "small" })
    await call("design_submit_verdict", { slug: "small", verdict_json: cleanVerdict(2, fullCov) })
    await call("design_respond", { slug: "small", response_json: JSON.stringify({ round: 2, design_revision: "v3", responses: [] }) })
    const st = await readState(dir, "small")
    expect(st.phase).toBe("converged")
    expect(st.decompose).toBe(false)
    expect(st.subsystems.length).toBe(0)
    expect(st.parent_slug).toBe(null)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const soloManifest = {
  system_slug: "solo",
  version: 1,
  subsystems: [
    { name: "svc", namespace: "SVC", title: "Svc", required: true, depends_on: [], domains: ["security"], mode: "fast", requirements: [{ id: "SVC-R-001", text: "r", priority: "must", system_reqs: ["R-001"] }], provides: [], requires: [] },
  ],
  interfaces: [],
  traceability: [{ system_req: "R-001", subsystems: ["svc"], subsystem_reqs: ["SVC-R-001"] }],
}

async function soloRoot(call: any, j: any, dir: string) {
  await call("design_start", { system: "Solo", brief: "b", slug: "solo", mode: "fast", decompose: true })
  await call("design_add_requirement", { slug: "solo", text: "sys", priority: "must" })
  await call("design_confirm_requirements", { slug: "solo" })
  await call("design_respond", { slug: "solo", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
  await call("design_begin_round", { slug: "solo" })
  await call("design_submit_verdict", { slug: "solo", verdict_json: cleanVerdict(1, fullCov) })
  await call("design_respond", { slug: "solo", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
}

async function convergeChild(call: any, slug: string, coverage: any) {
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
  await call("design_begin_round", { slug })
  await call("design_submit_verdict", { slug, verdict_json: cleanVerdict(1, coverage) })
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
  await call("design_begin_round", { slug })
  await call("design_submit_verdict", { slug, verdict_json: cleanVerdict(2, coverage) })
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 2, design_revision: "v3", responses: [] }) })
}

test("decomposition drift is surfaced and an accepted root can be re-ingested", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    const manifest = JSON.parse(JSON.stringify(soloManifest))
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(manifest) })

    // Simulate an accepted root with a pre-fix state (no stored digest): the
    // fallback signature must still detect the amended manifest.
    const root = await readState(dir, "solo")
    root.phase = "converged"
    delete root.decomposition_digest
    await writeState(dir, "solo", root)

    const amended = JSON.parse(JSON.stringify(manifest))
    amended.subsystems[0].provides = ["svc.api"]
    amended.subsystems[0].requires = ["svc.api"]
    amended.interfaces = [{ from: "svc", to: "svc", contract: "svc.api", system_reqs: ["R-001"] }]
    await fs.writeFile(path.join(dir, "docs", "design", "solo", "decomposition.json"), JSON.stringify(amended, null, 2))

    const drift = j(await call("design_status", { slug: "solo" }))
    expect(drift.decomposition.drift).toBe(true)
    expect(drift.decomposition.error).toContain("design_decompose")

    const re = j(await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(amended) }))
    expect(re.ok).toBe(true)
    const after = await readState(dir, "solo")
    expect(after.phase).toBe("converged")
    expect(after.interfaces.length).toBe(1)
    expect(after.decomposition_drift).toBe(false)
    expect(j(await call("design_status", { slug: "solo" })).decomposition.drift).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("root runs an integration round once its subsystem is accepted; rejection reopens it", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    expect((await readState(dir, "solo")).phase).toBe("awaiting_decomposition")
    expect(j(await call("design_begin_round", { slug: "solo" })).ok).toBe(false) // hold cannot be skipped
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    await convergeChild(call, "solo--svc", { dimensions: ["security"], examined: ["security"], gaps: [] })
    expect((await readState(dir, "solo--svc")).phase).toBe("converged")

    // the root was re-armed into its integration round
    let root = await readState(dir, "solo")
    expect(root.phase).toBe("falsifying")
    expect(root.dispatch).toBeTruthy()

    // the root rejects the (already accepted) subsystem -> it is reopened
    const rej = {
      round: root.round,
      verdict: "changes_required",
      findings: [{ id: "F-9", severity: "major", category: "security", claim: "iface", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x", subsystem_ref: "svc", action: "open" }],
      coverage: fullCov,
      no_new_falsifiable_claim: false,
    }
    await call("design_submit_verdict", { slug: "solo", verdict_json: JSON.stringify(rej) })
    await call("design_respond", { slug: "solo", response_json: JSON.stringify({ round: root.round, design_revision: "v4", responses: [{ finding_id: "F-9", disposition: "fix", rationale: "the subsystem must change; the root cannot fix it here" }] }) })
    const svc = await readState(dir, "solo--svc")
    expect(svc.phase).toBe("falsifying") // reopened and re-dispatched (integration rejection)
    expect(svc.dispatch).toBeTruthy()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("per-run configuration is recorded and applied to dispatch", async () => {
  const { dir, client, hooks, call } = await harness()
  try {
    const start = JSON.parse(await call("design_start", { system: "Cfg", brief: "b", slug: "cfg", preset: "deep", strict: true, architect_model: "openai/gpt-x", shell_policy: "allow", max_parallel: 2 }))
    expect(start.config.preset).toBe("deep")
    expect(start.config.strict).toBe(true)
    expect(start.config.models.architect).toBe("openai/gpt-x")
    expect(start.config.shellPolicy).toBe("allow")
    expect(start.config.max_parallel).toBe(2)

    await call("design_add_requirement", { slug: "cfg", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "cfg" })
    await call("design_dispatch", { slug: "cfg" }) // dispatches the Architect (initial design)

    const architect = (client.creates as any[]).find((c) => c?.agent === "architect")
    expect(architect.model).toEqual({ providerID: "openai", id: "gpt-x" })

    const st = await readState(dir, "cfg")
    expect(st.budgets.mode).toBe("deep")
    expect(st.allowAccepted).toBe(false)
    expect(st.shellPolicy).toBe("allow")
    expect(st.models.architect).toBe("openai/gpt-x")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_start seeds a drafted requirement ledger", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", {
      system: "Seed",
      brief: "b",
      slug: "seed",
      requirements: [
        { text: "First must", priority: "must", acceptance: "a" },
        { text: "Second should", priority: "should" },
      ],
    })
    const st = await readState(dir, "seed")
    expect(st.requirements.items.map((r: any) => r.id)).toEqual(["R-001", "R-002"])
    expect(st.requirements.items[1].priority).toBe("should")
    expect(st.requirements.items[0].acceptance).toBe("a")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a deleted run is not returned as the session's current run", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Gone", brief: "b", slug: "gone", mode: "fast" })
    await fs.rm(path.join(dir, "docs", "design", "gone"), { recursive: true, force: true })
    const list = JSON.parse(await call("design_list", {}))
    expect(list.current).toBe(null)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an untraced must subsystem requirement blocks the root", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    await call("design_add_requirement", { slug: "solo--svc", text: "extra must", priority: "must" })
    // The root guard reacts to the subsystem's ledger at once.
    expect((await readState(dir, "solo")).traceability_blocked).toBe(true)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) }) // re-ingest keeps it
    expect((await readState(dir, "solo")).traceability_blocked).toBe(true)
    expect(j(await call("design_status", { slug: "solo" })).traceability_blocked).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a decompose root holds for decomposition even when clean only at the round budget", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "Hold", brief: "b", slug: "hold", mode: "fast", decompose: true }) // max_rounds 3
    await call("design_add_requirement", { slug: "hold", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "hold" })
    await call("design_respond", { slug: "hold", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    // rounds 1-2 examine only part of the coverage (board not clean); round 3 is clean
    await call("design_begin_round", { slug: "hold" })
    await call("design_submit_verdict", { slug: "hold", verdict_json: cleanVerdict(1, partialCov) })
    await call("design_respond", { slug: "hold", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    await call("design_begin_round", { slug: "hold" })
    await call("design_submit_verdict", { slug: "hold", verdict_json: cleanVerdict(2, partialCov) })
    await call("design_respond", { slug: "hold", response_json: JSON.stringify({ round: 2, design_revision: "v3", responses: [] }) })
    await call("design_begin_round", { slug: "hold" })
    await call("design_submit_verdict", { slug: "hold", verdict_json: cleanVerdict(3, fullCov) })
    await call("design_respond", { slug: "hold", response_json: JSON.stringify({ round: 3, design_revision: "v4", responses: [] }) })
    expect((await readState(dir, "hold")).phase).toBe("awaiting_decomposition")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a configured max_parallel survives a manifest that omits it; children inherit the root tier", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "Par", brief: "b", slug: "par", preset: "deep", decompose: true, max_parallel: 3 })
    await call("design_add_requirement", { slug: "par", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "par" })
    await call("design_respond", { slug: "par", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "par" })
    await call("design_submit_verdict", { slug: "par", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "par", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const manifest = {
      system_slug: "par",
      version: 1,
      subsystems: [{ name: "svc", namespace: "SVC", title: "Svc", required: true, depends_on: [], domains: [], requirements: [{ id: "SVC-R-001", text: "r", priority: "must", system_reqs: ["R-001"] }], provides: [], requires: [] }],
      interfaces: [],
      traceability: [{ system_req: "R-001", subsystems: ["svc"], subsystem_reqs: ["SVC-R-001"] }],
    }
    await call("design_decompose", { slug: "par", decomposition_json: JSON.stringify(manifest) })
    expect((await readState(dir, "par")).max_parallel).toBe(3)
    expect((await readState(dir, "par--svc")).budgets.max_rounds).toBe(15) // deep inherited
    expect((await readState(dir, "par")).preset).toBe("deep")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("pausing a root pauses its subsystems; resume unpauses and re-pumps", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "Pause", brief: "b", slug: "pause", mode: "fast", decompose: true })
    await call("design_add_requirement", { slug: "pause", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "pause" })
    await call("design_respond", { slug: "pause", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "pause" })
    await call("design_submit_verdict", { slug: "pause", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "pause", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const reqs = (ns: string) => [{ id: `${ns}-R-001`, text: "r", priority: "must", system_reqs: ["R-001"] }]
    const manifest = {
      system_slug: "pause",
      version: 1,
      subsystems: [
        { name: "a", namespace: "A", title: "A", required: true, depends_on: [], domains: [], requirements: reqs("A"), provides: [], requires: [] },
        { name: "b", namespace: "B", title: "B", required: true, depends_on: [], domains: [], requirements: reqs("B"), provides: [], requires: [] },
      ],
      interfaces: [],
      traceability: [{ system_req: "R-001", subsystems: ["a", "b"], subsystem_reqs: ["A-R-001", "B-R-001"] }],
    }
    await call("design_decompose", { slug: "pause", decomposition_json: JSON.stringify(manifest) })
    await call("design_pause", { slug: "pause" })
    expect((await readState(dir, "pause")).paused).toBe(true)
    expect((await readState(dir, "pause--a")).paused).toBe(true)
    expect((await readState(dir, "pause--b")).paused).toBe(true)
    await call("design_resume", { slug: "pause" })
    expect((await readState(dir, "pause")).paused).toBe(false)
    expect((await readState(dir, "pause--a")).paused).toBe(false)
    expect((await readState(dir, "pause--b")).paused).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("invalid domains are dropped and design_config can switch the mode", async () => {
  const { dir, hooks, call } = await harness()
  try {
    const start = JSON.parse(await call("design_start", { system: "Dom", brief: "b", slug: "dom", domains: ["security", "bogus", "failure"] }))
    expect(start.config.domains).toEqual(["security", "failure"])
    const cfg = JSON.parse(await call("design_config", { slug: "dom", mode: "deep" }))
    expect(cfg.updated).toBe(true)
    expect(cfg.config.budgets.max_rounds).toBe(15)
    expect(cfg.config.preset).toBe("deep")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_start rejects an empty brief and design_add_requirement rejects a duplicate id", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    expect(j(await call("design_start", { system: "Bad", brief: "   ", slug: "bad" })).ok).toBe(false)
    await call("design_start", { system: "Dup", brief: "b", slug: "dup", mode: "fast" })
    await call("design_add_requirement", { slug: "dup", id: "R-001", text: "first", priority: "must" })
    const again = j(await call("design_add_requirement", { slug: "dup", id: "R-001", text: "second", priority: "must" }))
    expect(again.ok).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("spec-budget escalation is withdrawn when the design shrinks", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Spec", brief: "b", slug: "spec", mode: "fast" }) // 400-line budget
    await call("design_add_requirement", { slug: "spec", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "spec" })
    const big = Array.from({ length: 600 }, (_, i) => `line ${i}`).join("\n")
    await fs.writeFile(path.join(dir, "docs", "design", "spec", "03-architecture.md"), big)
    await call("design_respond", { slug: "spec", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    expect((await readState(dir, "spec")).escalation?.requirement_id).toBe("spec-budget")
    await call("design_begin_round", { slug: "spec" })
    await call("design_submit_verdict", { slug: "spec", verdict_json: cleanVerdict(1, fullCov) })
    await fs.writeFile(path.join(dir, "docs", "design", "spec", "03-architecture.md"), "small\n")
    await call("design_respond", { slug: "spec", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    expect((await readState(dir, "spec")).escalation).toBe(null)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const twoSubManifest = (sysSlug: string) => {
  const reqs = (ns: string) => [{ id: `${ns}-R-001`, text: "r", priority: "must", system_reqs: ["R-001"] }]
  return {
    system_slug: sysSlug,
    version: 1,
    subsystems: [
      { name: "a", namespace: "A", title: "A", required: true, depends_on: [], domains: [], requirements: reqs("A"), provides: [], requires: [] },
      { name: "b", namespace: "B", title: "B", required: true, depends_on: [], domains: [], requirements: reqs("B"), provides: [], requires: [] },
    ],
    interfaces: [],
    traceability: [{ system_req: "R-001", subsystems: ["a", "b"], subsystem_reqs: ["A-R-001", "B-R-001"] }],
  }
}

async function decomposeTwo(call: any, slug: string) {
  await call("design_start", { system: slug, brief: "b", slug, mode: "fast", decompose: true })
  await call("design_add_requirement", { slug, text: "sys", priority: "must" })
  await call("design_confirm_requirements", { slug })
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
  await call("design_begin_round", { slug })
  await call("design_submit_verdict", { slug, verdict_json: cleanVerdict(1, fullCov) })
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
  await call("design_decompose", { slug, decomposition_json: JSON.stringify(twoSubManifest(slug)) })
}

test("stopping a root stops its subsystems and they are not revived", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await decomposeTwo(call, "stop")
    await call("design_stop", { slug: "stop" })
    expect((await readState(dir, "stop")).phase).toBe("stopped")
    expect((await readState(dir, "stop--a")).phase).toBe("stopped")
    expect((await readState(dir, "stop--b")).phase).toBe("stopped")
    expect((await readState(dir, "stop--a")).dispatch).toBeFalsy()
    expect((await readState(dir, "stop--b")).dispatch).toBeFalsy()
    // a later re-ingest must not revive stopped subsystems
    await call("design_decompose", { slug: "stop", decomposition_json: JSON.stringify(twoSubManifest("stop")) })
    expect((await readState(dir, "stop--a")).phase).toBe("stopped")
    expect((await readState(dir, "stop--a")).dispatch).toBeFalsy()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_decompose rejects a manifest for a different system", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await decomposeTwo(call, "mism")
    const bad = twoSubManifest("other")
    const res = j(await call("design_decompose", { slug: "mism", decomposition_json: JSON.stringify(bad) }))
    expect(res.ok).toBe(false)
    expect(res.problems.some((p: string) => p.includes("system_slug"))).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a blocked root does not dispatch its remaining subsystems", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await decomposeTwo(call, "blk")
    // child a was pumped first (cap 1); drive it to an unaccepted terminal
    await call("design_respond", { slug: "blk--a", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "blk--a" })
    await call("design_submit_verdict", { slug: "blk--a", verdict_json: findingsVerdict(1, ["FA1", "FA2"]) })
    await call("design_respond", { slug: "blk--a", response_json: openRebuttals(1, ["FA1", "FA2"], "v2") })
    await call("design_begin_round", { slug: "blk--a" })
    await call("design_submit_verdict", { slug: "blk--a", verdict_json: findingsVerdict(2, ["FA3", "FA4"]) })
    await call("design_respond", { slug: "blk--a", response_json: openRebuttals(2, ["FA3", "FA4"], "v3") })
    expect((await readState(dir, "blk--a")).phase).toBe("no_progress")
    expect((await readState(dir, "blk")).phase).toBe("blocked")
    expect((await readState(dir, "blk--b")).dispatch).toBeFalsy()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function decomposeHold(call: any, slug: string) {
  await call("design_start", { system: slug, brief: "b", slug, mode: "fast", decompose: true })
  await call("design_add_requirement", { slug, text: "sys", priority: "must" })
  await call("design_confirm_requirements", { slug })
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
  await call("design_begin_round", { slug })
  await call("design_submit_verdict", { slug, verdict_json: cleanVerdict(1, fullCov) })
  await call("design_respond", { slug, response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
}

test("a stopped root refuses a decomposition re-ingest", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await decomposeTwo(call, "term2")
    await call("design_stop", { slug: "term2" })
    const res = j(await call("design_decompose", { slug: "term2", decomposition_json: JSON.stringify(twoSubManifest("term2")) }))
    expect(res.ok).toBe(false)
    expect((await readState(dir, "term2")).phase).toBe("stopped")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a manifest with an unknown subsystem domain is rejected", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await decomposeHold(call, "domx")
    const manifest = {
      system_slug: "domx",
      version: 1,
      subsystems: [{ name: "svc", namespace: "SVC", title: "Svc", required: true, depends_on: [], domains: ["bogus"], requirements: [{ id: "SVC-R-001", text: "r", priority: "must", system_reqs: ["R-001"] }], provides: [], requires: [] }],
      interfaces: [],
      traceability: [{ system_req: "R-001", subsystems: ["svc"], subsystem_reqs: ["SVC-R-001"] }],
    }
    const res = j(await call("design_decompose", { slug: "domx", decomposition_json: JSON.stringify(manifest) }))
    expect(res.ok).toBe(false)
    expect(res.problems.some((p: string) => p.includes("unknown domain"))).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_decide recomputes a child's parent block", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    await call("design_begin_round", { slug: "solo" })
    const block = {
      round: 2,
      verdict: "changes_required",
      findings: [{ id: "F-9", severity: "major", category: "security", claim: "iface", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x", subsystem_ref: "svc", action: "open" }],
      coverage: fullCov,
      no_new_falsifiable_claim: false,
    }
    await call("design_submit_verdict", { slug: "solo", verdict_json: JSON.stringify(block) })
    expect((await readState(dir, "solo--svc")).acceptance_blocked_by_parent).toBe("F-9")
    await call("design_decide", { slug: "solo", finding_id: "F-9", decision: "resolved", rationale: "user" })
    expect((await readState(dir, "solo--svc")).acceptance_blocked_by_parent).toBe(null)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a binding requirement_gap is escalated after the Architect answers, and withdrawn when fixed", async () => {
  const { dir, client, ctx, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Gap", brief: "b", slug: "gap", mode: "fast" })
    await call("design_add_requirement", { slug: "gap", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "gap" })
    await call("design_respond", { slug: "gap", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "gap" })
    const v = { round: 1, verdict: "changes_required", findings: [{ id: "F-1", severity: "major", category: "requirement_gap", claim: "c", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x", action: "open" }], coverage: fullCov, no_new_falsifiable_claim: false }
    await call("design_submit_verdict", { slug: "gap", verdict_json: JSON.stringify(v) })
    expect((await readState(dir, "gap")).escalation?.requirement_id).toBe("F-1")
    // Recorded, but the user is not asked before the Architect has answered.
    expect(client.prompts.some((p: any) => p?.sessionID === ctx.sessionID)).toBe(false)
    // resolving the finding withdraws the escalation
    await call("design_respond", { slug: "gap", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [{ finding_id: "F-1", disposition: "fix", rationale: "handled" }] }) })
    expect((await readState(dir, "gap")).escalation).toBe(null)
    expect(client.prompts.some((p: any) => p?.sessionID === ctx.sessionID)).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("verdict submission is idempotent and validates round/severity", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "V", brief: "b", slug: "v", mode: "fast" })
    await call("design_add_requirement", { slug: "v", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "v" })
    await call("design_respond", { slug: "v", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "v" })
    await call("design_submit_verdict", { slug: "v", verdict_json: cleanVerdict(1, fullCov) })
    expect(j(await call("design_submit_verdict", { slug: "v", verdict_json: cleanVerdict(1, fullCov) })).already).toBe(true)
    await call("design_respond", { slug: "v", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    await call("design_begin_round", { slug: "v" })
    expect(j(await call("design_submit_verdict", { slug: "v", verdict_json: cleanVerdict(1, fullCov) })).ok).toBe(false) // round mismatch
    const bad = { round: 2, verdict: "changes_required", findings: [{ id: "F-1", severity: "critical", category: "data", claim: "c", counterexample: "x", evidence: { class: "executable", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x" }], coverage: fullCov, no_new_falsifiable_claim: false }
    expect(j(await call("design_submit_verdict", { slug: "v", verdict_json: JSON.stringify(bad) })).ok).toBe(false) // bad severity
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("pausing a decomposed run clears every dispatch and aborts the running child", async () => {
  const { dir, client, hooks, call } = await harness()
  try {
    await decomposeTwo(call, "pz")
    const before = client.aborts.length
    await call("design_pause", { slug: "pz" })
    expect(client.aborts.length).toBeGreaterThan(before)
    expect((await readState(dir, "pz")).dispatch).toBeFalsy()
    expect((await readState(dir, "pz--a")).dispatch).toBeFalsy()
    expect((await readState(dir, "pz--a")).paused).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("resuming a pre-decomposition root re-dispatches it", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Rr", brief: "b", slug: "rr", mode: "fast", decompose: true })
    await call("design_add_requirement", { slug: "rr", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "rr" })
    await call("design_dispatch", { slug: "rr" })
    expect((await readState(dir, "rr")).dispatch).toBeTruthy()
    await call("design_pause", { slug: "rr" })
    expect((await readState(dir, "rr")).dispatch).toBeFalsy()
    await call("design_resume", { slug: "rr" })
    const st = await readState(dir, "rr")
    expect(st.phase).toBe("designing")
    expect(st.dispatch).toBeTruthy()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("resuming a blocked root reopens its failed subsystem", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await decomposeTwo(call, "blk2")
    await call("design_respond", { slug: "blk2--a", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "blk2--a" })
    await call("design_submit_verdict", { slug: "blk2--a", verdict_json: findingsVerdict(1, ["FA1", "FA2"]) })
    await call("design_respond", { slug: "blk2--a", response_json: openRebuttals(1, ["FA1", "FA2"], "v2") })
    await call("design_begin_round", { slug: "blk2--a" })
    await call("design_submit_verdict", { slug: "blk2--a", verdict_json: findingsVerdict(2, ["FA3", "FA4"]) })
    await call("design_respond", { slug: "blk2--a", response_json: openRebuttals(2, ["FA3", "FA4"], "v3") })
    expect((await readState(dir, "blk2")).phase).toBe("blocked")
    await call("design_resume", { slug: "blk2" })
    expect((await readState(dir, "blk2--a")).phase).not.toBe("no_progress")
    expect((await readState(dir, "blk2--a")).dispatch).toBeTruthy()
    expect((await readState(dir, "blk2")).phase).not.toBe("blocked")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a decompose root without a manifest wakes the Referee", async () => {
  const { dir, client, ctx, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Nm", brief: "b", slug: "nm", mode: "fast", decompose: true }) // confirm mode, no manifest written
    await call("design_add_requirement", { slug: "nm", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "nm" })
    await call("design_respond", { slug: "nm", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "nm" })
    await call("design_submit_verdict", { slug: "nm", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "nm", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const held = await readState(dir, "nm")
    expect(held.phase).toBe("awaiting_decomposition")
    // The Referee runs under the built-in build agent so it has the question tool.
    const ref = (client.prompts as any[]).find((p) => p?.sessionID === ctx.sessionID)
    expect(ref).toBeTruthy()
    expect(ref.text).toContain("question")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("decomposition auto-ingests the Architect's manifest at the hold", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Auto1", brief: "b", slug: "auto1", mode: "fast", decompose: true, decomposition: "auto" })
    await call("design_add_requirement", { slug: "auto1", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "auto1" })
    await call("design_respond", { slug: "auto1", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await fs.writeFile(path.join(dir, "docs", "design", "auto1", "decomposition.json"), JSON.stringify(twoSubManifest("auto1")))
    await call("design_begin_round", { slug: "auto1" })
    await call("design_submit_verdict", { slug: "auto1", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "auto1", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const st = await readState(dir, "auto1")
    expect(st.subsystems.length).toBe(2)
    expect(st.phase).not.toBe("awaiting_decomposition")
    expect((await readState(dir, "auto1--a")).phase).toBe("designing")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a user adjudication survives a later architect response", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Adj", brief: "b", slug: "adj", mode: "fast" })
    await call("design_add_requirement", { slug: "adj", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "adj" })
    await call("design_respond", { slug: "adj", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "adj" })
    await call("design_submit_verdict", { slug: "adj", verdict_json: findingsVerdict(1, ["F-001"]) })
    await call("design_decide", { slug: "adj", finding_id: "F-001", decision: "resolved", rationale: "user" })
    expect((await readState(dir, "adj")).open_findings[0].status).toBe("resolved")
    // The Architect responds with no disposition for F-001; the decision must stick.
    await call("design_respond", { slug: "adj", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const f = (await readState(dir, "adj")).open_findings.find((x: any) => x.id === "F-001")
    expect(f.status).toBe("resolved")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a stale ruling does not undo a finding the Architect already settled", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "Stale", brief: "b", slug: "stale", mode: "fast" })
    await call("design_add_requirement", { slug: "stale", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "stale" })
    await call("design_respond", { slug: "stale", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "stale" })
    await call("design_submit_verdict", { slug: "stale", verdict_json: findingsVerdict(1, ["F-001"]) })
    await call("design_respond", { slug: "stale", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [{ finding_id: "F-001", disposition: "fix" }] }) })
    expect((await readState(dir, "stale")).open_findings.find((f: any) => f.id === "F-001").status).toBe("resolved")
    // A question answered after the fix landed must not accept a risk that no longer exists.
    const settled = j(await call("design_decide", { slug: "stale", finding_id: "F-001", decision: "accepted_risk" }))
    expect(settled.already).toBe(true)
    const st = await readState(dir, "stale")
    expect(st.open_findings.find((f: any) => f.id === "F-001").status).toBe("resolved")
    expect(st.risks.some((r: any) => r.id === "F-001")).toBe(false)
    expect(j(await call("design_decide", { slug: "stale", finding_id: "F-001", decision: "resolved" })).already).toBe(true)
    // The user can still reopen it deliberately.
    expect(j(await call("design_decide", { slug: "stale", finding_id: "F-001", decision: "reopen" })).ok).not.toBe(false)
    expect((await readState(dir, "stale")).open_findings.find((f: any) => f.id === "F-001").status).toBe("binding")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_escalations lists and design_decide resolves across the effort", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await decomposeTwo(call, "esc2")
    await call("design_respond", { slug: "esc2--a", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "esc2--a" })
    const v = { round: 1, verdict: "changes_required", findings: [{ id: "FA", severity: "major", category: "requirement_gap", claim: "c", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x", action: "open" }], coverage: fullCov, no_new_falsifiable_claim: false }
    await call("design_submit_verdict", { slug: "esc2--a", verdict_json: JSON.stringify(v) })
    const esc = j(await call("design_escalations", {}))
    expect(esc.count).toBeGreaterThanOrEqual(1)
    expect(esc.escalations.some((e: any) => e.slug === "esc2--a" && e.finding?.id === "FA")).toBe(true)
    const dec = j(await call("design_decide", { finding_id: "FA", decision: "resolved" }))
    expect(dec.ok).toBe(true)
    expect(dec.slug).toBe("esc2--a")
    expect((await readState(dir, "esc2--a")).escalation).toBe(null)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("decomposition confirm mode holds ready and ingests from the file on approval", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "Conf1", brief: "b", slug: "conf1", mode: "fast", decompose: true }) // default confirm
    await call("design_add_requirement", { slug: "conf1", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "conf1" })
    await call("design_respond", { slug: "conf1", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await fs.writeFile(path.join(dir, "docs", "design", "conf1", "decomposition.json"), JSON.stringify(twoSubManifest("conf1")))
    await call("design_begin_round", { slug: "conf1" })
    await call("design_submit_verdict", { slug: "conf1", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "conf1", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const held = await readState(dir, "conf1")
    expect(held.phase).toBe("awaiting_decomposition")
    expect(held.decomposition_ready).toBe(true)
    expect(held.subsystems.length).toBe(0)
    // approval: ingest the written file (no decomposition_json)
    const dep = j(await call("design_decompose", { slug: "conf1" }))
    expect(dep.ok).toBe(true)
    expect(dep.subsystems.length).toBe(2)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// Wait for what the plugin does on a timer (the watchdog, recovery, a heartbeat write). A fixed
// sleep after which the result was asserted failed on a busy machine, where the timer runs late.
// The default stays under bun's 5 s per-test timeout, so a miss reads as this error and not as that one.
async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4_000, stepMs = 20) {
  const until = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > until) throw new Error(`waitFor: not met within ${timeoutMs} ms`)
    await sleep(stepMs)
  }
}

test("watchdog measures inactivity, not total turn duration", async () => {
  // A short window (600 ms) that still tolerates a busy machine; the turn stays active for twice that.
  // The host reports the turn as running, so the recovery sweep (two seconds after start-up) leaves it
  // to the watchdog this test is about.
  let running: Record<string, any> = {}
  const { dir, client, hooks, call, j, emit } = await harness({ watchdogMs: 600, watchdogSweepMs: 25 }, { status: () => running })
  try {
    await call("design_start", { system: "Watch", brief: "b", slug: "watch", mode: "fast" })
    await call("design_add_requirement", { slug: "watch", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "watch" })
    const d = j(await call("design_dispatch", { slug: "watch" }))
    expect(d.dispatch.role).toBe("architect")
    let st = await readState(dir, "watch")
    const child = st.dispatch.child_session_id
    running = { [child]: {} }

    // Keep the turn alive past the window with streamed activity.
    const touch = () => emit({ type: "session.text.delta", data: { sessionID: child, delta: "x" } })
    for (let i = 0; i < 48; i++) {
      await touch()
      await sleep(25)
    }
    st = await readState(dir, "watch")
    expect(st.dispatch).not.toBe(null)
    expect(st.dispatch.retries).toBe(0)
    expect(client.prompts.length).toBe(1)
    expect(client.aborts.length).toBe(0)

    // Go silent: the sweeper retries once, aborting the silent session first.
    await waitFor(async () => (await readState(dir, "watch")).dispatch?.retries === 1 && client.aborts.length === 1 && client.prompts.length === 2)
    expect(client.prompts.length).toBe(2)
    st = await readState(dir, "watch")

    // Stay silent: the retry also goes quiet, so the run stops with the reason.
    await waitFor(async () => (await readState(dir, "watch")).phase === "no_progress")
    st = await readState(dir, "watch")
    expect(st.stop_reason).toBe("watchdog_timeout")
    expect(st.dispatch).toBe(null)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("watchdog_ms run option overrides the plugin default", async () => {
  const { dir, hooks, call, j } = await harness({ watchdogMs: 120, watchdogSweepMs: 25 })
  try {
    await call("design_start", { system: "Watch2", brief: "b", slug: "watch2", mode: "fast" })
    const cfg = j(await call("design_config", { slug: "watch2", watchdog_ms: 60000 }))
    expect(cfg.config.watchdog_ms).toBe(60000)
    const st = await readState(dir, "watch2")
    expect(st.watchdog_ms).toBe(60000)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("design_decide targets an explicit subsystem slug when a finding id collides", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await decomposeTwo(call, "collide")
    const openFinding = {
      id: "F-001", severity: "major", category: "security", claim: "c", counterexample: "x",
      requirement_ids: ["A-R-001"], artifact_ref: "03-architecture.md#x",
      evidence_class: "authoritative", verification: "verified", status: "open", action: "open",
    }
    for (const sub of ["collide--a", "collide--b"]) {
      const st = await readState(dir, sub)
      st.open_findings = [{ ...openFinding }]
      await writeState(dir, sub, st)
    }
    // Ambiguous without a slug.
    const ambiguous = j(await call("design_decide", { finding_id: "F-001", decision: "resolved" }))
    expect(ambiguous.ok).toBe(false)
    expect(String(ambiguous.error)).toContain("explicit slug")
    // The exact subsystem slug (which contains `--`) selects only that run.
    const res = j(await call("design_decide", { slug: "collide--a", finding_id: "F-001", decision: "resolved" }))
    expect(res.ok).toBe(true)
    expect(res.slug).toBe("collide--a")
    expect((await readState(dir, "collide--a")).open_findings[0].status).toBe("resolved")
    expect((await readState(dir, "collide--b")).open_findings[0].status).toBe("open")
    expect((await readState(dir, "collide--a")).adjudications["F-001"]).toEqual({ decision: "resolved", round: 0 })
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// Regression tests.

async function readyRun(call: any, slug: string, extra: any = {}) {
  await call("design_start", { system: slug, brief: "b", slug, mode: "fast", ...extra })
  await call("design_add_requirement", { slug, text: "r", priority: "must" })
  await call("design_confirm_requirements", { slug })
}

const promptText = (p: any) => String(p?.text || "")

test("a session prompt failure drops the dead session and re-dispatches", async () => {
  let failed = false
  const { dir, client, hooks, call } = await harness({}, { promptError: () => (failed ? null : ((failed = true), new Error("Session not found"))) })
  try {
    await readyRun(call, "dead")
    await call("design_dispatch", { slug: "dead" })
    const st = await readState(dir, "dead")
    expect(client.prompts.length).toBe(2)
    const [dead, fresh] = client.ids
    expect(st.dispatch.child_session_id).toBe(fresh) // a fresh session, not the dead one
    expect(st.sessions.architect).toBe(fresh)
    expect(st.managed_sessions).not.toContain(dead)
    expect(client.aborts.some((a: any) => a.sessionID === dead)).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an escalation is not marked delivered when the Referee prompt fails", async () => {
  let fail = true
  const { dir, hooks, call, j } = await harness({}, {
    promptError: (args: any) => (fail && promptText(args).includes("needing the user's decision") ? new Error("delivery failed") : null),
  })
  try {
    await readyRun(call, "deliv")
    await fs.writeFile(path.join(dir, "docs", "design", "deliv", "03-architecture.md"), Array.from({ length: 600 }, (_, i) => `l${i}`).join("\n"))
    await call("design_respond", { slug: "deliv", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    const st = await readState(dir, "deliv")
    const esc = st.escalations.find((e: any) => e.requirement_id === "spec-budget")
    expect(esc.notified).toBe(false)
    expect(esc.delivery_error).toContain("referee prompt failed")
    // The state is still visible to the Referee; it is simply not advertised as delivered.
    expect(j(await call("design_status", { slug: "deliv" })).escalations.some((e: any) => e.requirement_id === "spec-budget")).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a pending ruling tells the Referee what to do when it cannot ask: do not stop, do not assume", async () => {
  // Seen live: in a session without a person, the host answers the question tool with "make
  // reasonable assumptions" — an invented ruling, for a Referee. The notice must say otherwise.
  const { dir, client, ctx, hooks, call } = await harness()
  try {
    await readyRun(call, "headless")
    await fs.writeFile(path.join(dir, "docs", "design", "headless", "03-architecture.md"), Array.from({ length: 600 }, (_, i) => `l${i}`).join("\n"))
    await call("design_respond", { slug: "headless", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    const notice = (client.prompts as any[]).find((p) => p?.sessionID === ctx.sessionID && promptText(p).includes("needing the user's decision"))
    expect(notice).toBeTruthy()
    const text = promptText(notice)
    expect(text).toContain("Call the question tool NOW")
    expect(text).toMatch(/non-interactive, do not stop and do not assume a ruling: leave every item pending/)
    expect(text).toContain("continue whatever you were doing that does not depend on them")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a recorded artifact with a masked exit or contradictory output is flagged", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "evid")
    const rec = j(await call("design_record_evidence", {
      slug: "evid",
      class: "authoritative",
      command: "check.sh; echo exit:$?",
      output: "SOME CHECKS FAILED",
      exit_code: 0,
      artifact_ref: "03-architecture.md#check",
    }))
    expect(rec.suspect).toContain("masked")
    const st = await readState(dir, "evid")
    expect(st.evidence[0].suspect).toContain("masked")
    expect(st.evidence[0].commit).toBe(null)
    expect(st.evidence[0].base_commit).toBe(null)
    expect(st.evidence[0].tag).toBe(null)
    expect(st.evidence[0].branch).toBe(null)
    expect(st.evidence[0].dirty).toBe(null)
    expect(st.evidence[0].environment.os).toBeTruthy()
    expect(st.evidence[0].script_digest).toMatch(/^[a-f0-9]{64}$/)
    expect(st.evidence[0].script_path).toBe("inline")
    expect(st.evidence[0].recorded_by).toBe("referee")
    expect(j(await call("design_status", { slug: "evid" })).suspect_evidence).toBe(1)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("evidence captures git state and the script digest", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "git-ev")
    execFileSync("git", ["init", "-q"], { cwd: dir })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir })
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir })
    const script = "#!/usr/bin/env bash\necho ok\n"
    const scriptPath = path.join(dir, "scripts", "check.sh")
    await fs.mkdir(path.dirname(scriptPath), { recursive: true })
    await fs.writeFile(scriptPath, script)
    await fs.writeFile(path.join(dir, "README.md"), "base\n")
    execFileSync("git", ["add", "."], { cwd: dir })
    execFileSync("git", ["commit", "-qm", "base"], { cwd: dir })
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()
    const expected = createHash("sha256").update(script).digest("hex")

    const rec = j(await call("design_record_evidence", {
      slug: "git-ev",
      class: "authoritative",
      command: "cd scripts && bash check.sh",
      output: "ok",
      artifact_ref: "03-architecture.md#x",
    }))
    expect(rec.commit).toBe(head)
    expect(rec.base_commit).toBe(head)
    expect(rec.tag).toBe("working-tree")
    expect(rec.branch).toBeTruthy()
    expect(rec.dirty).toBe(false)
    expect(rec.script_digest).toBe(expected)
    expect(rec.script_path).toBe("scripts/check.sh")
    const st = await readState(dir, "git-ev")
    expect(st.evidence[0].environment.os).toBeTruthy()
    expect(st.evidence[0].environment.arch).toBeTruthy()

    // The first record's own files make the tree dirty; commit them before testing
    // the clean-tag path.
    execFileSync("git", ["add", "."], { cwd: dir })
    execFileSync("git", ["commit", "-qm", "evidence 1"], { cwd: dir })
    await fs.writeFile(path.join(dir, "README.md"), "dirty\n")
    const dirty = j(await call("design_record_evidence", {
      slug: "git-ev",
      class: "authoritative",
      command: "bash scripts/check.sh",
      output: "ok2",
      artifact_ref: "03-architecture.md#x",
    }))
    expect(dirty.dirty).toBe(true)
    expect(dirty.tag).toBe("working-tree")

    execFileSync("git", ["checkout", "--", "README.md"], { cwd: dir })
    execFileSync("git", ["add", "."], { cwd: dir })
    execFileSync("git", ["commit", "-qm", "evidence 2"], { cwd: dir })
    execFileSync("git", ["tag", "v-test"], { cwd: dir })
    const tagged = j(await call("design_record_evidence", {
      slug: "git-ev",
      class: "authoritative",
      command: "bash scripts/check.sh",
      output: "ok3",
      artifact_ref: "03-architecture.md#x",
    }))
    expect(tagged.dirty).toBe(false)
    expect(tagged.tag).toBe("v-test")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a subsystem that stalls out blocks its root, and the retry prompt nudges the agent", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await decomposeTwo(call, "stall")
    const child = (await readState(dir, "stall--a")).dispatch.child_session_id
    await emit({ type: "session.status", data: { sessionID: child, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: child } })
    // Re-dispatched after a turn that ended without design_respond.
    const last = client.prompts[client.prompts.length - 1]
    expect(last.sessionID).toBe(child)
    expect(promptText(last)).toContain("ended without calling design_respond")
    // A second turn that ends the same way replaces the session: it has never completed one.
    await emit({ type: "session.status", data: { sessionID: child, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: child } })
    const fresh = (await readState(dir, "stall--a")).dispatch.child_session_id
    expect(fresh).not.toBe(child)
    // The fresh session gets the same two chances, and only then is the subsystem given up.
    for (let i = 0; i < 2; i++) {
      await emit({ type: "session.status", data: { sessionID: fresh, status: { type: "busy" } } })
      await emit({ type: "session.idle", data: { sessionID: fresh } })
    }
    const a = await readState(dir, "stall--a")
    expect(a.phase).toBe("no_progress")
    expect(a.stop_reason).toBe("dispatch_stalled")
    // The root learns of it (it used to wait forever on a stale "designing").
    expect((await readState(dir, "stall")).phase).toBe("blocked")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an integration rejection is reworked, the subsystem re-accepts, and the root re-verifies", async () => {
  const { dir, hooks, call, emit, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    await convergeChild(call, "solo--svc", { dimensions: ["security"], examined: ["security"], gaps: [] })
    let root = await readState(dir, "solo")
    expect(root.phase).toBe("falsifying")
    const rootTurn = root.dispatch.child_session_id
    const rej = {
      round: root.round,
      verdict: "changes_required",
      findings: [{ id: "F-9", severity: "major", category: "security", claim: "iface mismatch", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x", subsystem_ref: "SVC", action: "open" }],
      coverage: fullCov,
      no_new_falsifiable_claim: false,
    }
    await call("design_submit_verdict", { slug: "solo", verdict_json: JSON.stringify(rej) })
    await call("design_respond", { slug: "solo", response_json: JSON.stringify({ round: root.round, design_revision: "v4", responses: [{ finding_id: "F-9", disposition: "fix", rationale: "the subsystem must change; the root cannot fix it here" }] }) })
    // The root's turn ends; it waits for the reworking subsystem.
    await emit({ type: "session.idle", data: { sessionID: rootTurn } })
    root = await readState(dir, "solo")
    expect(root.dispatch).toBe(null)
    expect(root.waiting_on).toEqual(["solo--svc"])
    let svc = await readState(dir, "solo--svc")
    expect(svc.phase).toBe("falsifying")
    // The subsystem sees what the parent rejected (matched by namespace).
    const ctx = j(await call("design_get_context", { slug: "solo--svc", role: "architect" }))
    expect(ctx.parent_block_findings[0].claim).toBe("iface mismatch")
    // One rework round later it can accept (it used to be blocked forever).
    const childCov = { dimensions: ["security"], examined: ["security"], gaps: [] }
    await call("design_submit_verdict", { slug: "solo--svc", verdict_json: cleanVerdict(svc.round, childCov) })
    await call("design_respond", { slug: "solo--svc", response_json: JSON.stringify({ round: svc.round, design_revision: "v4", responses: [] }) })
    svc = await readState(dir, "solo--svc")
    expect(svc.phase).toBe("converged")
    // ...and the root re-runs integration to re-verify.
    root = await readState(dir, "solo")
    expect(root.phase).toBe("falsifying")
    expect(root.round).toBe(3)
    expect(root.dispatch).toBeTruthy()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("optional subsystems are designed too, after required ones", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await decomposeHold(call, "opt")
    const reqs = (ns: string) => [{ id: `${ns}-R-001`, text: "r", priority: "must", system_reqs: ["R-001"] }]
    const manifest = {
      system_slug: "opt",
      version: 1,
      subsystems: [
        { name: "extra", namespace: "EX", required: false, requirements: reqs("EX") },
        { name: "core", namespace: "CO", required: true, requirements: reqs("CO") },
      ],
      traceability: [{ system_req: "R-001", subsystem_reqs: ["CO-R-001"] }],
    }
    await call("design_decompose", { slug: "opt", decomposition_json: JSON.stringify(manifest) })
    expect((await readState(dir, "opt--core")).dispatch).toBeTruthy() // required first (cap 1)
    expect((await readState(dir, "opt--extra")).dispatch).toBeFalsy()
    await convergeChild(call, "opt--core", fullCov)
    expect((await readState(dir, "opt--extra")).dispatch).toBeTruthy() // then the optional one
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("the parallel cap counts subsystems already in progress", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await decomposeTwo(call, "cap") // a started, b waiting (cap 1)
    // Swap roles: b is in progress without a dispatch, a has not started.
    const a = await readState(dir, "cap--a")
    const b = await readState(dir, "cap--b")
    Object.assign(b, { round: 1, design_revision: "v1", phase: "responding", dispatch: null })
    Object.assign(a, { round: 0, design_revision: "v0", phase: "designing", dispatch: null })
    await writeState(dir, "cap--a", a)
    await writeState(dir, "cap--b", b)
    await call("design_config", { slug: "cap", max_parallel: 1 }) // pumps
    expect((await readState(dir, "cap--b")).dispatch?.role).toBe("architect") // re-driven
    expect((await readState(dir, "cap--a")).dispatch).toBeFalsy() // b holds the only slot
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("subsystems inherit the root's settings; a re-ingest neither rewinds the root nor drops subsystems", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "inh", brief: "b", slug: "inh", mode: "fast", decompose: true, architect_model: "openai/gpt-x", shell_policy: "allow", strict: true, watchdog_ms: 60000 })
    await call("design_add_requirement", { slug: "inh", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "inh" })
    await call("design_respond", { slug: "inh", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "inh" })
    await call("design_submit_verdict", { slug: "inh", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "inh", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    await call("design_decompose", { slug: "inh", decomposition_json: JSON.stringify(twoSubManifest("inh")) })
    const a = await readState(dir, "inh--a")
    expect(a.models.architect).toBe("openai/gpt-x")
    expect(a.shellPolicy).toBe("allow")
    expect(a.allowAccepted).toBe(false)
    expect(a.watchdog_ms).toBe(60000)
    const root = await readState(dir, "inh")
    expect(root.integration_base_round).toBe(1)
    // The root is mid-integration-round: a re-ingest must not rewind it.
    root.phase = "falsifying"
    await writeState(dir, "inh", root)
    expect(j(await call("design_decompose", { slug: "inh", decomposition_json: JSON.stringify(twoSubManifest("inh")) })).ok).toBe(true)
    expect((await readState(dir, "inh")).phase).toBe("falsifying")
    // Dropping an established subsystem would orphan its run.
    const dropped = twoSubManifest("inh")
    dropped.subsystems = dropped.subsystems.slice(0, 1)
    dropped.traceability = [{ system_req: "R-001", subsystems: ["a"], subsystem_reqs: ["A-R-001"] }]
    const res = j(await call("design_decompose", { slug: "inh", decomposition_json: JSON.stringify(dropped) }))
    expect(res.ok).toBe(false)
    expect(res.problems.some((p: string) => p.includes("dropped: b"))).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an interrupted execution does not consume the retry; a failed one does", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "abrt")
    await call("design_dispatch", { slug: "abrt" })
    const child = (await readState(dir, "abrt")).dispatch.child_session_id
    await emit({ type: "session.execution.interrupted", data: { sessionID: child } })
    let st = await readState(dir, "abrt")
    expect(st.dispatch.retries).toBe(0)
    expect(client.prompts.length).toBe(1)
    await emit({ type: "session.execution.failed", data: { sessionID: child, error: { type: "unknown", message: "overloaded" } } })
    st = await readState(dir, "abrt")
    expect(st.dispatch.retries).toBe(1)
    expect(client.prompts.length).toBe(2)
    expect(promptText(client.prompts[1])).toContain("previous attempt was interrupted")
    // The control: an interrupt the handler does answer, the user's, pauses the run at once. (Without
    // it this test asserted only that nothing happened, which a removed handler also satisfies.)
    await emit({ type: "session.execution.interrupted", data: { sessionID: child, reason: "user" } })
    st = await readState(dir, "abrt")
    expect(st).toMatchObject({ paused: true, paused_reason: "user_interrupt", dispatch: null })
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("recovery re-drives a turn the restart killed, and never touches another worktree's runs", async () => {
  const { dir, client, hooks, call } = await harness({}, { status: () => ({}) }) // nothing is busy
  const other = await fs.mkdtemp(path.join(os.tmpdir(), "crucible-other-"))
  try {
    await readyRun(call, "rec")
    await call("design_dispatch", { slug: "rec" })
    const before = await readState(dir, "rec")
    // A run in another worktree, registered by another process, mid-dispatch.
    const foreign = { ...before, slug: "far", effort: "far", run_id: "far-1", session_id: null }
    await fs.mkdir(path.join(other, "docs", "design", "far", ".crucible"), { recursive: true })
    await fs.writeFile(path.join(other, "docs", "design", "far", ".crucible", "state.json"), JSON.stringify(foreign))
    const regFile = path.join(dataHome, "opencode-crucible", "sessions.json")
    const reg = JSON.parse(await fs.readFile(regFile, "utf8"))
    reg["ses_far"] = { current: "far", runs: { far: { dir: other, at: new Date().toISOString() } } }
    await fs.writeFile(regFile, JSON.stringify(reg))

    // Recovery is scheduled 2 s after the plugin instance loads.
    // (Recovery clears the dead dispatch before it re-drives, so null is not the outcome.)
    await waitFor(async () => {
      const now = await readState(dir, "rec")
      return !!now.dispatch && now.dispatch.attempt_id !== before.dispatch.attempt_id
    })
    const after = await readState(dir, "rec")
    // The young dispatch was dead: re-driven at once.
    expect(after.dispatch).toBeTruthy()
    expect(after.dispatch.attempt_id).not.toBe(before.dispatch.attempt_id)
    expect(after.stall_count).toBe(1)
    expect(client.prompts.length).toBe(2)
    const far = JSON.parse(await fs.readFile(path.join(other, "docs", "design", "far", ".crucible", "state.json"), "utf8"))
    expect(far.dispatch.attempt_id).toBe(before.dispatch.attempt_id) // untouched
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(other, { recursive: true, force: true })
  }
}, 30_000)

const hasRule = (rules: any[], action: string, resource: string, effect: string) =>
  rules.some((r) => r.action === action && r.resource === resource && r.effect === effect)

test("shell policy: child sessions get policy rules; destructive is denied", async () => {
  for (const [options, ext, shell] of [[{ shellPolicy: "ask" }, "ask", "ask"], [{}, "deny", "allow"]] as const) {
    const { dir, client, hooks, call } = await harness(options)
    try {
      await readyRun(call, "sh")
      await call("design_dispatch", { slug: "sh" })
      const child = (await readState(dir, "sh")).dispatch.child_session_id
      const rules = client.creates.at(-1).permissions
      expect(hasRule(rules, "shell", "*", shell)).toBe(true)
      expect(hasRule(rules, "external_directory", "*", ext)).toBe(true)
      const event: any = { action: "shell", sessionID: child, resources: ["rm -rf /"], effect: "allow" }
      await hooks.permissionEvaluate(event)
      expect(event.effect).toBe("deny")
      expect(event.message).toContain("Crucible guard")
    } finally {
      await hooks.dispose?.()
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

test("a blocklist refusal says why, and the hint about read-only git belongs to git refusals alone", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await readyRun(call, "hints")
    await call("design_dispatch", { slug: "hints" })
    const child = (await readState(dir, "hints")).dispatch.child_session_id
    const refuse = async (command: string) => {
      const event: any = { action: "shell", sessionID: child, resources: [command], effect: "allow" }
      await hooks.permissionEvaluate(event)
      expect(event.effect).toBe("deny")
      return String(event.message)
    }
    expect(await refuse("git push --force origin master")).toMatch(/^Crucible guard: this command is refused: a repository-changing git command \(read-only git such as status, log, diff and show is allowed\)\.$/)
    for (const [command, reason] of [
      ['truncate -s 0 "$CRUCIBLE_SCRATCH/f"', "truncate -s 0 empties a file"],
      ["find . -name '*.tmp' -delete", "find removes what it matches"],
      ["rm -rf /", "it removes the filesystem root"],
    ] as const) {
      // Seen live: the git hint was appended to a refusal about truncate.
      expect(await refuse(command)).toBe(`Crucible guard: this command is refused: ${reason}.`)
    }
    const logged = (await fs.readFile(path.join(dir, "docs", "design", "hints", ".crucible", "refusals.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(logged.map((r) => r.error)).toContain("Crucible guard: this command is refused: truncate -s 0 empties a file.")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

const asked = (sessionID: string) => ({ type: "permission.asked", data: { id: "per_1", sessionID, action: "external_directory", resources: ["/etc/*"] } })

test("permission.asked: guarded rejects for dispatched sessions only, with feedback", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "pa")
    await call("design_dispatch", { slug: "pa" })
    const child = (await readState(dir, "pa")).dispatch.child_session_id
    await emit(asked("ses_unrelated"))
    expect(client.rejects.length).toBe(0)
    await emit(asked(child))
    expect(client.rejects.length).toBe(1)
    expect(client.rejects[0].sessionID).toBe(child)
    expect(client.rejects[0].requestID).toBe("per_1")
    expect(client.rejects[0].decision).toBe("reject")
    // A rejection with feedback lets the agent continue its turn.
    expect(client.rejects[0].message).toContain("Refused automatically")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("permission.asked under ask: no reject, watchdog paused until replied", async () => {
  const { dir, client, hooks, call, emit } = await harness({ watchdogSweepMs: 20 })
  try {
    const { watchdogs } = await import("../src/server/state")
    // A window narrower than the silent wait below, so a clock that was not paused would fire in it.
    await readyRun(call, "pk", { shell_policy: "ask", watchdog_ms: 150 })
    await call("design_dispatch", { slug: "pk" })
    const child = (await readState(dir, "pk")).dispatch.child_session_id
    await emit(asked(child))
    expect(client.rejects.length).toBe(0)
    // Paused the moment the prompt arrived, not when a queued job got round to it. (An independent
    // review removed that line and this test still passed: it slept inside a window it never left.)
    expect(watchdogs.get(child)?.pending.size).toBe(1)
    await sleep(400) // several windows, with the turn silent: waiting on the user is not inactivity
    expect(client.aborts.length).toBe(0)
    expect(client.prompts.length).toBe(1)
    await emit({ type: "permission.replied", data: { sessionID: child, requestID: "per_1", reply: "once" } })
    expect(watchdogs.get(child)?.pending.size).toBe(0)
    await waitFor(() => client.aborts.length >= 1)
    expect(client.aborts.length).toBeGreaterThanOrEqual(1)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("two permission prompts: answering one keeps the clock paused until the other is answered", async () => {
  // Found by an independent review: the wait was one boolean, so the first reply released it.
  const { dir, client, hooks, call, emit } = await harness({ watchdogSweepMs: 20 })
  const { watchdogs } = await import("../src/server/state")
  try {
    await readyRun(call, "twoperm", { shell_policy: "ask", watchdog_ms: 150 })
    await call("design_dispatch", { slug: "twoperm" })
    const child = (await readState(dir, "twoperm")).dispatch.child_session_id
    await emit(asked(child))
    await emit({ type: "permission.asked", data: { id: "per_2", sessionID: child, action: "shell", resources: ["ls /etc"] } })
    await emit({ type: "permission.replied", data: { sessionID: child, requestID: "per_1", reply: "once" } })
    expect(watchdogs.get(child)?.pending.size).toBe(1)
    await sleep(400)
    expect(client.aborts.length).toBe(0)
    await emit({ type: "permission.replied", data: { sessionID: child, requestID: "per_2", reply: "once" } })
    expect(watchdogs.get(child)?.pending.size).toBe(0)
    await waitFor(() => client.aborts.length >= 1)
    expect(client.aborts.length).toBeGreaterThanOrEqual(1)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("policy change updates a reused role session once", async () => {
  const { dir, client, hooks, call, callAs, emit } = await harness()
  try {
    await readyRun(call, "pc")
    await call("design_dispatch", { slug: "pc" })
    const architect = (await readState(dir, "pc")).dispatch.child_session_id
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const permUpdates = () => client.updates.filter((u: any) => u.permissions)
    expect(permUpdates().length).toBe(0)
    await call("design_config", { slug: "pc", shell_policy: "allow" })
    const falsifier = (await readState(dir, "pc")).dispatch.child_session_id
    await callAs(falsifier)("design_submit_verdict", { slug: "pc", verdict_json: findingsVerdict(1, ["F-1"]) })
    await emit({ type: "session.idle", data: { sessionID: falsifier } })
    // The falsifier session was created under "allow"; the architect is reused with the stale policy.
    await call("design_respond", { slug: "pc", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) }).catch(() => {})
    const st = await readState(dir, "pc")
    expect(st.dispatch?.child_session_id ?? architect).toBeTruthy()
    const ups = permUpdates().filter((u: any) => u.sessionID === architect)
    expect(ups.length).toBe(1)
    expect(hasRule(ups[0].permissions, "external_directory", "*", "allow")).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("dispatched agents are held to their role's tools and files", async () => {
  const { dir, hooks, call, callAs, emit, j } = await harness()
  try {
    await readyRun(call, "role")
    await call("design_dispatch", { slug: "role" })
    const architect = (await readState(dir, "role")).dispatch.child_session_id
    const asArchitect = callAs(architect)
    await expect(asArchitect("design_begin_round", { slug: "role" })).rejects.toThrow(/Referee only/)
    await expect(asArchitect("design_submit_verdict", { slug: "role", verdict_json: cleanVerdict(1, fullCov) })).rejects.toThrow(/falsifier only/)
    await expect(asArchitect("design_stop", {})).rejects.toThrow(/Referee only/)
    expect(j(await asArchitect("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })).ok).toBe(true)
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const falsifier = (await readState(dir, "role")).dispatch.child_session_id
    expect(falsifier).not.toBe(architect)
    const asFalsifier = callAs(falsifier)
    await expect(asFalsifier("design_record_decision", { decision: "x" })).rejects.toThrow(/architect only/)
    await expect(asFalsifier("design_decide", { finding_id: "F-1", decision: "resolved" })).rejects.toThrow(/Referee only/)
    await expect(asFalsifier("design_start", { system: "x", brief: "b" })).rejects.toThrow(/Referee only/)

    // File guards run in the V2 permission hook: an edit is denied with a reason.
    const edit = async (sessionID: string, ...files: string[]) => {
      const event: any = { action: "edit", sessionID, resources: files.map((f) => path.resolve(dir, f)), effect: "allow" }
      await hooks.permissionEvaluate(event)
      return event
    }
    expect((await edit(falsifier, "docs/design/role/03-architecture.md")).message).toMatch(/Falsifier never edits/)
    expect((await edit(falsifier, "docs/design/role/07-review-log.md")).effect).toBe("allow")
    expect((await edit(architect, "docs/design/role/07-review-log.md")).message).toMatch(/owned by the Falsifier/)
    expect((await edit(architect, "docs/design/role/.crucible/state.json")).message).toMatch(/\.crucible/)
    expect((await edit(architect, "docs/design/other-run/03-architecture.md")).message).toMatch(/own run directory/)
    expect((await edit(architect, "docs/design/role/03-architecture.md")).effect).toBe("allow")
    expect((await edit(architect, "src/app.ts")).message).toMatch(/own run directory/)
    expect((await edit(falsifier, "README.md")).message).toMatch(/own run directory/)
    expect((await edit(architect, path.join(os.tmpdir(), "opencode", "scratch.py"))).effect).toBe("allow")
    // A patch touching a protected file is denied; the check is per resource.
    expect((await edit(falsifier, "docs/design/role/05-risks.md")).message).toMatch(/Falsifier never edits/)
    const shell = async (sessionID: string, command: string) => {
      const event: any = { action: "shell", sessionID, resources: [command], effect: "allow" }
      await hooks.permissionEvaluate(event)
      return event
    }
    expect((await shell(falsifier, "git commit -m x")).message).toMatch(/repository-changing/)
    expect((await shell(falsifier, "git status")).effect).toBe("allow")
    // The user's own session is never restricted.
    expect((await edit("ses_user", "docs/design/role/.crucible/state.json")).effect).toBe("allow")
    expect((await edit("ses_user", "src/app.ts")).effect).toBe("allow")
    expect((await shell("ses_user", "git commit -m x")).effect).toBe("allow")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("model refs: 'inherit' clears an override; a malformed ref is rejected", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    const bad = j(await call("design_start", { system: "m", brief: "b", slug: "m", architect_model: "gpt-4" }))
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain("provider/model")
    await call("design_start", { system: "m", brief: "b", slug: "m", architect_model: "openai/gpt-x", falsifier_model: "inherit" })
    expect((await readState(dir, "m")).models).toEqual({ architect: "openai/gpt-x" })
    await call("design_config", { slug: "m", architect_model: "inherit" })
    expect((await readState(dir, "m")).models).toEqual({})
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_config applies decomposition settings and re-measures coverage for new domains", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "cf", brief: "b", slug: "cf", mode: "fast" })
    const res = j(await call("design_config", { slug: "cf", decompose: true, decomposition: "auto", domains: ["security", "bogus"] }))
    expect(res.updated).toBe(true)
    expect(res.warnings[0]).toContain("bogus")
    const st = await readState(dir, "cf")
    expect(st.decompose).toBe(true)
    expect(st.decomposition_mode).toBe("auto")
    expect(st.coverage.gaps).toEqual(["security"])
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("ledger amendments stay frozen; subsystem requirements are validated", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "led")
    await call("design_add_requirement", { slug: "led", text: "late must", priority: "must" })
    const st = await readState(dir, "led")
    expect(st.requirements.version).toBe(2)
    expect(st.requirements.frozen).toBe(true)
    await soloRoot(call, j, dir)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    expect(j(await call("design_add_requirement", { slug: "solo--svc", id: "X-R-9", text: "t", priority: "must" })).error).toContain("SVC-R-")
    expect(j(await call("design_add_requirement", { slug: "solo--svc", text: "t", priority: "must", system_reqs: ["R-404"] })).error).toContain("R-404")
    expect(j(await call("design_add_requirement", { slug: "solo--svc", text: "t", priority: "must", system_reqs: ["R-001"] })).ok).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a new session takes over the run's dialogs; lookups work from an unbound session", async () => {
  const { dir, hooks, call, callAs, j } = await harness()
  try {
    await readyRun(call, "sess")
    await call("design_respond", { slug: "sess", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "sess" })
    const gap = { round: 1, verdict: "changes_required", findings: [{ id: "G-1", severity: "major", category: "requirement_gap", claim: "c", counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x" }], coverage: fullCov, no_new_falsifiable_claim: false }
    await call("design_submit_verdict", { slug: "sess", verdict_json: JSON.stringify(gap) })
    // A brand-new session (e.g. after a restart) sees and decides it.
    const fresh = callAs("ses_new")
    const esc = j(await fresh("design_escalations", {}))
    expect(esc.escalations.some((e: any) => e.escalation.requirement_id === "G-1")).toBe(true)
    await fresh("design_dispatch", { slug: "sess" })
    expect((await readState(dir, "sess")).session_id).toBe("ses_new")
    expect(j(await fresh("design_decide", { finding_id: "G-1", decision: "accepted_risk" })).ok).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("resume gives a reopened run fresh counters; stopping a finished run keeps its outcome", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "rs")
    const st = await readState(dir, "rs")
    Object.assign(st, { phase: "no_progress", stop_reason: "dispatch_stalled", stall_count: 2, gate_stall_streak: 2, dispatch_error_count: 1 })
    await writeState(dir, "rs", st)
    await call("design_resume", { slug: "rs" })
    const after = await readState(dir, "rs")
    expect(after.phase).toBe("designing")
    expect([after.stall_count, after.gate_stall_streak, after.dispatch_error_count]).toEqual([0, 0, 0])

    await readyRun(call, "done")
    const done = await readState(dir, "done")
    done.phase = "converged"
    await writeState(dir, "done", done)
    const res = j(await call("design_stop", { slug: "done" }))
    expect(res.already).toBe(true)
    expect((await readState(dir, "done")).phase).toBe("converged")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("stopped subsystems resume at the phase they stopped from", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await decomposeTwo(call, "sf")
    await call("design_respond", { slug: "sf--a", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "sf--a" })
    await call("design_submit_verdict", { slug: "sf--a", verdict_json: findingsVerdict(1, ["FA1"]) })
    expect((await readState(dir, "sf--a")).phase).toBe("responding")
    await call("design_stop", { slug: "sf" })
    expect((await readState(dir, "sf--a")).stopped_from).toBe("responding")
    await call("design_resume", { slug: "sf" })
    // The unanswered verdict is answered, not skipped.
    expect((await readState(dir, "sf--a")).phase).toBe("responding")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a run under a nested docs/design root is addressed by its real path", async () => {
  const { dir, client, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "nest", brief: "b", slug: "nest", mode: "fast" })
    await fs.mkdir(path.join(dir, "proj", "docs", "design"), { recursive: true })
    await fs.rename(path.join(dir, "docs", "design", "nest"), path.join(dir, "proj", "docs", "design", "nest"))
    await fs.rm(path.join(dir, "docs"), { recursive: true, force: true })
    await call("design_add_requirement", { slug: "nest", text: "r", priority: "must" })
    await call("design_confirm_requirements", { slug: "nest" })
    await call("design_dispatch", { slug: "nest" })
    expect(promptText(client.prompts[client.prompts.length - 1])).toContain("Working directory: proj/docs/design/nest")
    expect(j(await call("design_get_context", { slug: "nest" })).design_dir).toBe("proj/docs/design/nest")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("explicit slugs are normalized and cannot escape the design root", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "Bank", brief: "b", mode: "fast" })
    expect(j(await call("design_status", { slug: "Bank" })).slug).toBe("bank")
    await expect(call("design_status", { slug: "../../bank" })).resolves.toContain('"slug": "bank"')
    await expect(call("design_status", { slug: "../../etc" })).rejects.toThrow(/'etc'/)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("the spec budget counts markdown in subdirectories", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await readyRun(call, "sub")
    await fs.mkdir(path.join(dir, "docs", "design", "sub", "adr"), { recursive: true })
    await fs.writeFile(path.join(dir, "docs", "design", "sub", "adr", "big.md"), Array.from({ length: 600 }, (_, i) => `l${i}`).join("\n"))
    await call("design_respond", { slug: "sub", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    const st = await readState(dir, "sub")
    expect(st.spec_lines).toBeGreaterThan(600)
    expect(st.escalation?.requirement_id).toBe("spec-budget")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a deleted child session is replaced at once", async () => {
  const { dir, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "del")
    await call("design_dispatch", { slug: "del" })
    const child = (await readState(dir, "del")).dispatch.child_session_id
    await emit({ type: "session.deleted", data: { sessionID: child } })
    const st = await readState(dir, "del")
    expect(st.dispatch.child_session_id).not.toBe(child)
    expect(st.dispatch.retries).toBe(1)
    expect(st.managed_sessions).not.toContain(child)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("invalid responses and verdicts are rejected with the reason, not silently ignored", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "val")
    await call("design_respond", { slug: "val", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "val" })
    const withAction = JSON.parse(findingsVerdict(1, ["F-1"]))
    withAction.findings[0].action = "accepted_risk"
    expect(j(await call("design_submit_verdict", { slug: "val", verdict_json: JSON.stringify(withAction) })).error).toContain("invalid action")
    await call("design_submit_verdict", { slug: "val", verdict_json: findingsVerdict(1, ["F-1"]) })
    const bad = j(await call("design_respond", { slug: "val", response_json: JSON.stringify({ round: 1, responses: [{ finding_id: "F-1", disposition: "fixed" }] }) }))
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain("invalid disposition")
    const ghost = j(await call("design_respond", { slug: "val", response_json: JSON.stringify({ round: 1, responses: [{ finding_id: "F-9", disposition: "fix" }] }) }))
    expect(ghost.error).toContain("'F-9'")
    const st = await readState(dir, "val")
    expect(st.phase).toBe("responding")
    expect(st.design_revision).toBe("v1")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a weak rebuttal keeps gating and is put to the user; reopen re-runs the ladder", async () => {
  const { dir, client, hooks, call, ctx, j } = await harness()
  try {
    await readyRun(call, "weak", { mode: "standard" })
    await call("design_respond", { slug: "weak", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "weak" })
    const v = JSON.parse(findingsVerdict(1, ["F-1", "F-2"]))
    v.findings[1].artifact_ref = "" // noise
    await call("design_submit_verdict", { slug: "weak", verdict_json: JSON.stringify(v) })
    // Classified at submission: the gate is visible during responding.
    expect(j(await call("design_status", { slug: "weak" })).open_findings.find((f: any) => f.id === "F-1").status).toBe("binding")
    await call("design_respond", {
      slug: "weak",
      response_json: JSON.stringify({ round: 1, responses: [{ finding_id: "F-1", disposition: "rebut", refutation_evidence: { class: "belief", detail: "no" } }] }),
    })
    const st = await readState(dir, "weak")
    const f1 = st.open_findings.find((f: any) => f.id === "F-1")
    expect(f1.contested).toBe(true)
    expect(st.history[0].gate).toBe(1)
    const esc = st.escalations.find((e: any) => e.requirement_id === "F-1")
    expect(esc.notified).toBe(true)
    expect(client.prompts.some((p: any) => p.sessionID === ctx.sessionID && promptText(p).includes("F-1"))).toBe(true)
    // Reopening a noise finding re-runs the ladder (it stays noise).
    await call("design_decide", { slug: "weak", finding_id: "F-2", decision: "resolved" })
    const reopened = j(await call("design_decide", { slug: "weak", finding_id: "F-2", decision: "reopen" }))
    expect(reopened.finding.status).toBe("rejected_noise")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("deciding on a finished run rewrites its open-issues report; notices can be acknowledged", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "fin")
    await fs.writeFile(path.join(dir, "docs", "design", "fin", "03-architecture.md"), Array.from({ length: 600 }, (_, i) => `l${i}`).join("\n"))
    await call("design_respond", { slug: "fin", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    const ack = j(await call("design_decide", { finding_id: "spec-budget", decision: "accepted_risk" }))
    expect(ack.acknowledged).toBe(true)
    expect(j(await call("design_escalations", {})).count).toBe(0)
    const st = await readState(dir, "fin")
    Object.assign(st, { phase: "budget_stopped", open_findings: [{ id: "F-1", severity: "major", category: "data", status: "binding", claim: "loses writes", round: 1 }] })
    await writeState(dir, "fin", st)
    await call("design_decide", { slug: "fin", finding_id: "F-1", decision: "accepted_risk" })
    const report = await fs.readFile(path.join(dir, "docs", "design", "fin", "08-open-issues.md"), "utf8")
    expect(report).toContain("| F-1 | major | data | user | loses writes |")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a live turn's activity is persisted for the TUI", async () => {
  const { dir, hooks, call, emit } = await harness({ heartbeatMs: 10 })
  try {
    await readyRun(call, "hb")
    await call("design_dispatch", { slug: "hb" })
    const child = (await readState(dir, "hb")).dispatch.child_session_id
    await emit({ type: "session.text.delta", data: { sessionID: child, delta: "x" } })
    await waitFor(async () => !!(await readState(dir, "hb")).dispatch?.last_activity_at)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("first activity starts the dispatch and publishes the active inactivity window", async () => {
  const { dir, hooks, call, emit } = await harness({ watchdogMs: 60_000, watchdogSweepMs: 25, heartbeatMs: 10 })
  try {
    await readyRun(call, "live")
    await call("design_dispatch", { slug: "live" })
    let st = await readState(dir, "live")
    const child = st.dispatch.child_session_id
    expect(st.dispatch.started).toBe(false)
    expect(st.dispatch.watchdog_ms).toBe(60_000)

    // A missed busy event must not leave started false when activity is observed.
    await emit({ type: "session.text.delta", data: { sessionID: child, delta: "x" } })
    await waitFor(async () => (await readState(dir, "live")).dispatch?.started === true)
    st = await readState(dir, "live")
    expect(st.dispatch.last_activity_at).toBeTruthy()
    expect(st.dispatch.watchdog_ms).toBe(60_000)

    // While a tool runs, the TUI reads the same 30-minute window as the watchdog.
    await emit({ type: "session.tool.input.started", data: { sessionID: child, id: "tool-1" } })
    await waitFor(async () => (await readState(dir, "live")).dispatch?.watchdog_ms === 30 * 60 * 1000)
    st = await readState(dir, "live")

    // Completion restores the run's base window.
    await emit({ type: "session.tool.success", data: { sessionID: child, id: "tool-1" } })
    await waitFor(async () => (await readState(dir, "live")).dispatch?.watchdog_ms === 60_000)
    st = await readState(dir, "live")
    expect(st.dispatch.watchdog_ms).toBe(60_000)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("auto-ingest at the round budget starts integration instead of stopping the root", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "ab", brief: "b", slug: "ab", mode: "fast", decompose: true, decomposition: "auto" }) // max_rounds 3
    await call("design_add_requirement", { slug: "ab", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "ab" })
    await call("design_respond", { slug: "ab", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await fs.writeFile(path.join(dir, "docs", "design", "ab", "decomposition.json"), JSON.stringify(twoSubManifest("ab")))
    // Rounds 1-2 examine only part of the coverage; round 3 is clean, exactly at the budget.
    for (const round of [1, 2] as const) {
      await call("design_begin_round", { slug: "ab" })
      await call("design_submit_verdict", { slug: "ab", verdict_json: cleanVerdict(round, partialCov) })
      await call("design_respond", { slug: "ab", response_json: JSON.stringify({ round, design_revision: `v${round + 1}`, responses: [] }) })
    }
    await call("design_begin_round", { slug: "ab" })
    await call("design_submit_verdict", { slug: "ab", verdict_json: cleanVerdict(3, fullCov) })
    await call("design_respond", { slug: "ab", response_json: JSON.stringify({ round: 3, design_revision: "v4", responses: [] }) })
    const root = await readState(dir, "ab")
    expect(root.subsystems.length).toBe(2)
    expect(root.phase).toBe("designing") // not budget_stopped
    expect(root.integration_base_round).toBe(3)
    expect((await readState(dir, "ab--a")).dispatch).toBeTruthy()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a new verdict withdraws the previous round's finding escalations", async () => {
  const { dir, client, ctx, hooks, call } = await harness()
  try {
    await readyRun(call, "esr", { mode: "standard" })
    await call("design_respond", { slug: "esr", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "esr" })
    const gap = (round: number) => JSON.stringify({ round, verdict: "changes_required", findings: [{ id: "F-1", severity: "major", category: round === 1 ? "requirement_gap" : "data", claim: `c${round}`, counterexample: "x", evidence: { class: "authoritative", verification: "verified" }, requirement_ids: ["R-001"], artifact_ref: "03-architecture.md#x" }], coverage: fullCov, no_new_falsifiable_claim: false })
    await call("design_submit_verdict", { slug: "esr", verdict_json: gap(1) })
    expect(client.prompts.some((p: any) => p?.sessionID === ctx.sessionID)).toBe(false)
    await call("design_respond", { slug: "esr", response_json: openRebuttals(1, ["F-1"]) })
    expect((await readState(dir, "esr")).escalations.some((e: any) => e.requirement_id === "F-1")).toBe(true)
    expect(client.prompts.some((p: any) => p?.sessionID === ctx.sessionID && promptText(p).includes("F-1"))).toBe(true)
    await call("design_begin_round", { slug: "esr" })
    // Round 2's F-1 is an unrelated data finding: the round-1 gap escalation is gone.
    await call("design_submit_verdict", { slug: "esr", verdict_json: gap(2) })
    expect((await readState(dir, "esr")).escalations.some((e: any) => e.requirement_id === "F-1")).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("dispatched executable evidence must come from a bash run the agent made", async () => {
  const { dir, hooks, call, callAs, emit, j } = await harness()
  try {
    await readyRun(call, "cap")
    await call("design_dispatch", { slug: "cap" })
    const architect = (await readState(dir, "cap")).dispatch.child_session_id
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const falsifier = (await readState(dir, "cap")).dispatch.child_session_id
    const asFalsifier = callAs(falsifier)
    const lie = { slug: "cap", class: "executable", command: "echo hi", output: "LIES", exit_code: 7 }
    expect(j(await asFalsifier("design_record_evidence", lie)).ok).toBe(false)
    await hooks.toolAfter({
      tool: "shell",
      sessionID: falsifier,
      id: "c",
      input: { command: "echo hi" },
      status: "completed",
      result: { output: { output: "hi\n", exit: 0, truncated: false }, content: [{ type: "text", text: "hi\n" }], metadata: { exit: 0 } },
    })
    const res = j(await asFalsifier("design_record_evidence", lie))
    expect(res.ok).toBe(true)
    expect(res.captured).toBe(true)
    const ev = (await readState(dir, "cap")).evidence.find((e: any) => e.id === res.id)
    expect(ev.output_preview).toBe("hi\n")
    expect(ev.exit_code).toBe(0)
    // The Referee's own evidence is still self-reported.
    const ref = j(await call("design_record_evidence", { slug: "cap", class: "executable", command: "ls", output: "typed", exit_code: 0 }))
    expect(ref.ok).toBe(true)
    expect(ref.captured).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a held finding gates until the user decides; reused ids are rejected; the ruling re-scores the finished run", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "held") // fast: 3 rounds, k 2
    await call("design_respond", { slug: "held", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    // Round 1: F-001 is rebutted without evidence (contested), F-002 is fixed.
    await call("design_begin_round", { slug: "held" })
    await call("design_submit_verdict", { slug: "held", verdict_json: findingsVerdict(1, ["F-001", "F-002"]) })
    const weak = { finding_id: "F-001", disposition: "rebut", refutation_evidence: { class: "belief", detail: "no" } }
    await call("design_respond", { slug: "held", response_json: JSON.stringify({ round: 1, responses: [weak, { finding_id: "F-002", disposition: "fix" }] }) })
    // Round 2: the Falsifier does not re-raise F-001, yet it stays on the board, gating and escalated.
    await call("design_begin_round", { slug: "held" })
    const reuse = j(await call("design_submit_verdict", { slug: "held", verdict_json: findingsVerdict(2, ["F-002"]) }))
    expect(reuse.ok).toBe(false)
    expect(reuse.error).toContain("reuses the id")
    expect(reuse.error).toContain("F-003")
    await call("design_submit_verdict", { slug: "held", verdict_json: cleanVerdict(2, fullCov) })
    await call("design_respond", { slug: "held", response_json: JSON.stringify({ round: 2, responses: [] }) })
    let st = await readState(dir, "held")
    expect(st.open_findings.find((f: any) => f.id === "F-001")).toMatchObject({ round: 1, contested: true, held: true })
    expect(st.escalations.some((e: any) => e.requirement_id === "F-001")).toBe(true)
    expect(st.history[1]).toMatchObject({ gate: 1, round_gate: 0 })
    // Round 3 is clean but F-001 still gates: the budget runs out.
    await call("design_begin_round", { slug: "held" })
    await call("design_submit_verdict", { slug: "held", verdict_json: cleanVerdict(3, fullCov) })
    await call("design_respond", { slug: "held", response_json: JSON.stringify({ round: 3, responses: [] }) })
    expect((await readState(dir, "held")).phase).toBe("budget_stopped")
    // The user's ruling was all it waited for.
    const decided = j(await call("design_decide", { slug: "held", finding_id: "F-001", decision: "resolved" }))
    expect(decided.status.phase).toBe("converged")
    st = await readState(dir, "held")
    expect(st.escalations.length).toBe(0)
    expect(await fs.readFile(path.join(dir, "docs", "design", "held", "08-open-issues.md"), "utf8")).toContain("Terminal phase: converged")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an acceptance resting on Architect fixes waits for a verification round", async () => {
  for (const reraise of [false, true]) {
    const { dir, client, hooks, call, j } = await harness()
    try {
      const slug = reraise ? "vfail" : "vok"
      await readyRun(call, slug) // fast: 3 rounds, k 2
      await call("design_respond", { slug, response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
      for (const r of [1, 2, 3]) {
        const id = `F-00${r}`
        await call("design_begin_round", { slug })
        expect(j(await call("design_submit_verdict", { slug, verdict_json: findingsVerdict(r, [id]) })).ok).toBe(true)
        await call("design_respond", { slug, response_json: JSON.stringify({ round: r, responses: [{ finding_id: id, disposition: "fix" }] }) })
      }
      let st = await readState(dir, slug)
      expect(st.phase).toBe("designing")
      expect(st.verify.ids).toContain("F-003")
      await call("design_dispatch", { slug })
      const last = promptText((client.prompts as any[])[client.prompts.length - 1])
      expect(last).toContain("VERIFICATION PASS")
      expect(last).toContain("F-003")
      if (!reraise) {
        expect(j(await call("design_submit_verdict", { slug, verdict_json: cleanVerdict(4, fullCov) })).ok).toBe(true)
        st = await readState(dir, slug)
        expect(st.phase).toBe("accepted_with_reservations")
      } else {
        const ev = j(await call("design_record_evidence", { slug, class: "executable", command: "x", output: "still broken" }))
        const v = JSON.parse(findingsVerdict(4, ["F-003"]))
        v.findings[0].evidence = { class: "executable", verification: "verified", artifact_id: ev.id }
        expect(j(await call("design_submit_verdict", { slug, verdict_json: JSON.stringify(v) })).ok).toBe(true)
        st = await readState(dir, slug)
        expect(st.phase).toBe("budget_stopped")
        expect(st.stop_reason).toBe("fix_not_verified")
      }
    } finally {
      await hooks.dispose?.()
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

test("a Falsifier-requested finding is escalated at verdict time, stays held after an Architect fix, and reopens as binding", async () => {
  const { dir, client, ctx, hooks, call, j } = await harness()
  try {
    await readyRun(call, "ask")
    await call("design_respond", { slug: "ask", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "ask" })
    const v = JSON.parse(findingsVerdict(1, ["F-001"]))
    v.findings[0].action = "needs_adjudication"
    expect(j(await call("design_submit_verdict", { slug: "ask", verdict_json: JSON.stringify(v) })).ok).toBe(true)
    let st = await readState(dir, "ask")
    expect(st.phase).toBe("responding")
    expect(st.escalations.some((e: any) => e.requirement_id === "F-001")).toBe(true)
    // Not put to the user until the Architect has answered.
    expect((client.prompts as any[]).some((p) => p?.sessionID === ctx.sessionID && promptText(p).includes("F-001"))).toBe(false)
    await call("design_respond", { slug: "ask", response_json: JSON.stringify({ round: 1, responses: [{ finding_id: "F-001", disposition: "fix" }] }) })
    st = await readState(dir, "ask")
    expect(st.open_findings.find((f: any) => f.id === "F-001")).toMatchObject({ status: "needs_adjudication", contested: true })
    expect(st.history[0].gate).toBe(1)
    // Now the Referee is woken with the Architect's answer in hand.
    const asked = (client.prompts as any[]).find((p) => p?.sessionID === ctx.sessionID && promptText(p).includes("F-001"))
    expect(asked).toBeTruthy()
    expect(promptText(asked)).toContain("Architect answered fix")
    await call("design_decide", { slug: "ask", finding_id: "F-001", decision: "reopen" })
    st = await readState(dir, "ask")
    expect(st.adjudications["F-001"]).toEqual({ decision: "binding", round: 1 })
    expect(st.open_findings.find((f: any) => f.id === "F-001").status).toBe("binding")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("root hand-off lists subsystem loose ends", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    const child = await readState(dir, "solo--svc")
    child.open_findings = [{ id: "SVC-F-001", severity: "minor", category: "failure", status: "advisory", claim: "orphaned hold" }]
    child.risks = [{ id: "SVC-F-002", severity: "major", category: "data", accepted_by: "accept_risk", claim: "accepted at the subsystem" }]
    await writeState(dir, "solo--svc", child)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    const root = await readState(dir, "solo")
    expect(root.children[0].findings).toEqual([
      { id: "SVC-F-001", severity: "minor", category: "failure", status: "advisory", claim: "orphaned hold", subsystem: "SVC" },
    ])
    expect(root.children[0].risks).toEqual([
      { id: "SVC-F-002", severity: "major", category: "data", accepted_by: "accept_risk", claim: "accepted at the subsystem", subsystem: "SVC" },
    ])
    const h = JSON.parse(await call("design_get_context", { slug: "solo", role: "falsifier" }))
    expect(h.subsystem_loose_ends).toEqual([
      { subsystem: "SVC", id: "SVC-F-001", severity: "minor", category: "failure", status: "advisory", claim: "orphaned hold" },
      { subsystem: "SVC", id: "SVC-F-002", severity: "major", category: "data", status: "accepted_risk", claim: "accepted at the subsystem" },
    ])
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("design_amend_requirement rewrites the ledger, keeps history, and rejects bad calls", async () => {
  const { dir, hooks, call, callAs, j } = await harness()
  try {
    await readyRun(call, "amd")
    expect(j(await call("design_amend_requirement", { slug: "amd", id: "R-999", text: "x", reason: "t" })).ok).toBe(false)
    expect(j(await call("design_amend_requirement", { slug: "amd", id: "R-001", reason: "t" })).ok).toBe(false)
    expect(j(await call("design_amend_requirement", { slug: "amd", id: "R-001", text: "new text", reason: "user ruling on F-006" })).ok).toBe(true)
    const st = await readState(dir, "amd")
    expect(st.requirements.version).toBe(2)
    expect(st.requirements.items[0].text).toBe("new text")
    expect(st.requirements.items[0].amended[0]).toMatchObject({ version: 2, reason: "user ruling on F-006", before: { text: "r", priority: "must" } })
    const md = await fs.readFile(`${dir}/docs/design/amd/01-requirements.md`, "utf8")
    expect(md).toContain("new text (amended v2)")
    await call("design_dispatch", { slug: "amd" })
    const child = (await readState(dir, "amd")).dispatch.child_session_id
    await expect(callAs(child)("design_amend_requirement", { slug: "amd", id: "R-001", text: "z", reason: "t" })).rejects.toThrow(/Referee only/)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

for (const mode of ["confirm", "auto"] as const) {
  test(`decompose root verifies closed majors before the hold opens (${mode})`, async () => {
    const { dir, hooks, call, client, j } = await harness()
    try {
      await call("design_start", { system: "vr", brief: "b", slug: "vr", mode: "fast", decompose: true, decomposition: mode })
      await call("design_add_requirement", { slug: "vr", text: "sys", priority: "must" })
      await call("design_confirm_requirements", { slug: "vr" })
      await call("design_respond", { slug: "vr", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
      await fs.writeFile(path.join(dir, "docs", "design", "vr", "decomposition.json"), JSON.stringify(twoSubManifest("vr")))
      await call("design_begin_round", { slug: "vr" })
      expect(j(await call("design_submit_verdict", { slug: "vr", verdict_json: findingsVerdict(1, ["F-001"]) })).ok).toBe(true)
      await call("design_respond", { slug: "vr", response_json: JSON.stringify({ round: 1, responses: [{ finding_id: "F-001", disposition: "fix" }] }) })
      const s = await readState(dir, "vr")
      expect(s.phase).toBe("designing")
      expect(s.verify.target).toBe("awaiting_decomposition")
      expect(s.verify.ids).toContain("F-001")
      expect(s.subsystems.length).toBe(0)
      await call("design_dispatch", { slug: "vr" })
      const last = promptText(client.prompts[client.prompts.length - 1])
      expect(last).toContain("VERIFICATION PASS")
      expect(last).toContain("split into subsystems")
      expect(j(await call("design_submit_verdict", { slug: "vr", verdict_json: cleanVerdict(2, fullCov) })).ok).toBe(true)
      const end = await readState(dir, "vr")
      if (mode === "confirm") {
        expect(end.phase).toBe("awaiting_decomposition")
        expect(end.decomposition_ready).toBe(true)
      } else {
        expect(end.subsystems.length).toBe(2)
        expect(end.phase).toBe("designing")
      }
    } finally {
      await hooks.dispose?.()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
}

test("design_amend_requirement is allowed mid-round (responding) but not on a terminal run", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "amr")
    await call("design_respond", { slug: "amr", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "amr" })
    expect(j(await call("design_submit_verdict", { slug: "amr", verdict_json: findingsVerdict(1, ["F-001"]) })).ok).toBe(true)
    expect((await readState(dir, "amr")).phase).toBe("responding")
    expect(j(await call("design_amend_requirement", { slug: "amr", id: "R-001", text: "ruled", reason: "user ruling" })).ok).toBe(true)
    expect((await readState(dir, "amr")).requirements.items[0].text).toBe("ruled")
    await call("design_stop", { slug: "amr" })
    expect(j(await call("design_amend_requirement", { slug: "amr", id: "R-001", text: "late", reason: "t" })).ok).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("the shell rewrite marks dispatched sessions only and carries the scratch dir", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await readyRun(call, "env")
    await call("design_dispatch", { slug: "env" })
    const child = (await readState(dir, "env")).dispatch.child_session_id
    const run = async (sessionID: string, command: string) => {
      const input: any = { command }
      await hooks.toolBefore({ tool: "shell", sessionID, id: "c", input })
      return input.command as string
    }
    const marked = await run(child, "echo hi")
    expect(marked).toContain(`export CRUCIBLE_SESSION='${child}' CRUCIBLE_WORKTREE='${dir}' CRUCIBLE_SCRATCH=`)
    expect(marked.endsWith("echo hi")).toBe(true)
    const scratch = /CRUCIBLE_SCRATCH='([^']*)'/.exec(marked)?.[1]
    expect(scratch?.endsWith(path.join("crucible", "env"))).toBe(true)
    expect((await fs.stat(scratch!)).isDirectory()).toBe(true)
    expect(await run("ses_user", "echo hi")).toBe("echo hi")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== "linux")("a finished turn kills processes marked with its session", async () => {
  const { dir, hooks, call, emit } = await harness()
  const sleeps: ReturnType<typeof Bun.spawn>[] = []
  try {
    await readyRun(call, "reap")
    await call("design_dispatch", { slug: "reap" })
    const child = (await readState(dir, "reap")).dispatch.child_session_id
    const marked = Bun.spawn(["sleep", "300"], { env: { ...process.env, CRUCIBLE_SESSION: child } })
    const other = Bun.spawn(["sleep", "300"])
    sleeps.push(marked, other)
    await emit({ type: "session.status", data: { sessionID: child, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: child } })
    const timeout = new Promise((r) => setTimeout(() => r("alive"), 3000))
    expect(await Promise.race([marked.exited, timeout])).not.toBe("alive")
    expect(() => process.kill(other.pid, 0)).not.toThrow()
  } finally {
    for (const p of sleeps) p.kill("SIGKILL")
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("dispatched shell docker/podman runs are labelled; scratch dir is per run", async () => {
  const { dir, client, hooks, call } = await harness()
  try {
    await readyRun(call, "sc")
    await call("design_dispatch", { slug: "sc" })
    const child = (await readState(dir, "sc")).dispatch.child_session_id
    const run = async (sessionID: string, command: string) => {
      const input: any = { command }
      await hooks.toolBefore({ tool: "shell", sessionID, id: "c", input })
      return input.command as string
    }
    const a = await run(child, "docker run --rm -d postgres:16")
    expect(a).toContain(`docker run --label crucible.session=${child} --label crucible.worktree='${dir}' --rm`)
    expect(await run(child, "podman container run alpine")).toContain(`--label crucible.session=${child}`)
    expect(await run("ses_user", "docker run alpine")).toBe("docker run alpine")
    const plain = await run(child, "echo docker running")
    expect(plain).toContain("echo docker running")
    expect(plain).not.toContain("--label")

    const scratch = /CRUCIBLE_SCRATCH='([^']*)'/.exec(plain)?.[1]
    expect(scratch?.endsWith("/crucible/sc")).toBe(true)
    expect((await fs.stat(scratch!)).isDirectory()).toBe(true)
    const last = client.prompts[client.prompts.length - 1]
    expect(promptText(last)).toContain(scratch!)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a gating finding cannot leave the board unanswered", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "unanswered")
    await call("design_respond", { slug: "unanswered", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "unanswered" })
    const verdict = JSON.parse(findingsVerdict(1, ["F-001"]))
    verdict.findings[0].severity = "blocker"
    expect(j(await call("design_submit_verdict", { slug: "unanswered", verdict_json: JSON.stringify(verdict) })).ok).toBe(true)
    // The Architect ignores the blocker: refused, with the finding named, and the round not scored.
    const silent = j(await call("design_respond", { slug: "unanswered", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) }))
    expect(silent.ok).toBe(false)
    expect(silent.error).toContain("no disposition for 'F-001' (blocker, binding)")
    let st = await readState(dir, "unanswered")
    expect(st.phase).toBe("responding")
    expect(st.history.length).toBe(0)
    // An explicit disposition is accepted and recorded with the finding.
    const fixed = j(
      await call("design_respond", {
        slug: "unanswered",
        response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [{ finding_id: "F-001", disposition: "fix", rationale: "r", artifact_change: "03-architecture.md#a" }] }),
      }),
    )
    expect(fixed.ok).toBe(true)
    st = await readState(dir, "unanswered")
    expect(st.open_findings[0]).toMatchObject({ id: "F-001", status: "resolved", disposition: "fix" })
    expect(st.history.length).toBe(1)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a verdict must cite a real requirement and an existing file", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "cites")
    await call("design_respond", { slug: "cites", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) }) // leaves 03-architecture.md
    await call("design_begin_round", { slug: "cites" })
    const patched = (over: any, ids = ["F-001"]) => {
      const v = JSON.parse(findingsVerdict(1, ids))
      for (const f of v.findings) Object.assign(f, typeof over === "function" ? over(f) : over)
      return JSON.stringify(v)
    }
    const unknown = j(await call("design_submit_verdict", { slug: "cites", verdict_json: patched({ requirement_ids: ["R-999"] }) }))
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toContain("cites requirement 'R-999'")
    expect(unknown.error).toContain("(R-001)")
    const ghost = j(await call("design_submit_verdict", { slug: "cites", verdict_json: patched({ artifact_ref: "no-such-file.md#nowhere" }) }))
    expect(ghost.error).toContain("names no existing file")
    expect((await readState(dir, "cites")).verdicts).toEqual({})
    // The shapes agents really write all pass, in one verdict.
    await fs.writeFile(path.join(dir, "docs", "design", "cites", "04-decisions.md"), "# Decisions\n")
    const shapes = ["03-architecture.md#C-507", "03-architecture.md §2 emit.api, §3.1", "03-architecture.md §9; 04-decisions.md D-031"]
    const real = j(await call("design_submit_verdict", { slug: "cites", verdict_json: patched((f: any) => ({ artifact_ref: shapes[Number(f.id.slice(-1)) - 1] }), ["F-001", "F-002", "F-003"]) }))
    expect(real.ok).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a subsystem may cite its parent's requirements, but nothing invented", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await decomposeTwo(call, "cite2")
    await call("design_respond", { slug: "cite2--a", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "cite2--a" })
    // findingsVerdict cites R-001, the root's requirement: legal from inside the subsystem.
    expect(j(await call("design_submit_verdict", { slug: "cite2--a", verdict_json: findingsVerdict(1, ["FA1"]) })).ok).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a status trailer's exit code is recovered instead of sinking the record", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "trailer")
    const rec = j(
      await call("design_record_evidence", { slug: "trailer", class: "executable", command: `pytest -q; echo "exit=$?"`, output: "1 failed, 2 passed\nexit=1\n", exit_code: 0 }),
    )
    expect(rec.ok).toBe(true)
    expect(rec.exit_code).toBe(1)
    expect(rec.exit_code_recovered).toBe(true)
    expect(rec.suspect).toBe(null)
    expect(rec.hint).toContain("Recorded exit code 1")
    const stored = (await readState(dir, "trailer")).evidence.find((e: any) => e.id === rec.id)
    expect(stored).toMatchObject({ exit_code: 1, exit_code_recovered: true, suspect: null })
    // A trailer that prints 0 over a failing output is a contradiction either way.
    const lying = j(
      await call("design_record_evidence", { slug: "trailer", class: "executable", command: `pytest -q; echo "exit=$?"`, output: "=== 1 failed, 2 passed in 0.01s ===\nexit=0\n", exit_code: 0 }),
    )
    expect(lying.suspect).toContain("masked")
    // What cannot be recovered is refused with a reason and a way out.
    const masked = j(await call("design_record_evidence", { slug: "trailer", class: "executable", command: "npm test || echo failed", output: "3 tests failed", exit_code: 0 }))
    expect(masked.ok).toBe(true)
    expect(masked.suspect).toContain("masks")
    expect(masked.hint).toContain("cannot back a binding finding")
    expect(j(await call("design_status", { slug: "trailer" })).suspect_evidence).toBe(2)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a repeated identical shell command is refused within one turn", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await readyRun(call, "loop")
    await call("design_dispatch", { slug: "loop" })
    const architect = (await readState(dir, "loop")).dispatch.child_session_id
    const ran = (command: string) =>
      hooks.toolAfter({ tool: "shell", sessionID: architect, id: Math.random().toString(36).slice(2), input: { command }, status: "completed", result: { output: "ok", metadata: { exit: 0 } } })
    const evaluate = async (command: string) => {
      const event: any = { action: "shell", sessionID: architect, resources: [command], effect: "allow" }
      await hooks.permissionEvaluate(event)
      return event
    }
    await ran("git status")
    expect((await evaluate("git status")).effect).toBe("allow")
    await ran("git status")
    await ran("git status")
    const fourth = await evaluate("git status")
    expect(fourth.effect).toBe("deny")
    expect(fourth.message).toContain("already run 3 times this turn")
    // Another command is unaffected.
    expect((await evaluate("git log --oneline")).effect).toBe("allow")
    // The per-run 'allow' policy opens directories, not the loop guard.
    await call("design_config", { slug: "loop", shell_policy: "allow" })
    expect((await evaluate("git status")).effect).toBe("deny")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("plugin options are per worktree", async () => {
  const a = await harness({ watchdogMs: 111_000 })
  const b = await harness({ watchdogMs: 222_000 })
  try {
    // Both worktrees are loaded in one process; the later setup must not overwrite the earlier's options.
    for (const [h, slug, ms] of [
      [a, "wa", 111_000],
      [b, "wb", 222_000],
    ] as const) {
      await readyRun(h.call, slug)
      await h.call("design_dispatch", { slug })
      expect((await readState(h.dir, slug)).dispatch.watchdog_ms).toBe(ms)
    }
  } finally {
    for (const h of [a, b]) {
      await h.hooks.dispose?.()
      await fs.rm(h.dir, { recursive: true, force: true })
    }
  }
})

test("the session registry forgets runs whose state is gone", async () => {
  // The sweep's own timer does the pruning. Its delay must outlast this setup on a loaded machine
  // (state writes are flushed to disk), or the sweep runs before the second run is registered and
  // the prune waited for below never comes.
  const { dir, hooks, call, j, ctx } = await harness({ recoverDelayMs: 1500 })
  try {
    await readyRun(call, "kept")
    await readyRun(call, "gone")
    const registryFile = path.join(dataHome, "opencode-crucible", "sessions.json")
    expect(Object.keys(JSON.parse(await fs.readFile(registryFile, "utf8"))[ctx.sessionID].runs)).toEqual(["kept", "gone"])
    await fs.rm(path.join(dir, "docs", "design", "gone"), { recursive: true, force: true })
    // A binding to a worktree that is not on this machine right now (detached, unmounted) is kept.
    const beforePrune = JSON.parse(await fs.readFile(registryFile, "utf8"))
    beforePrune[ctx.sessionID].runs.far = { dir: path.join(dir, "detached-disk", "project"), at: new Date().toISOString() }
    await fs.writeFile(registryFile, JSON.stringify(beforePrune))
    // Recovery, which prunes, runs shortly after setup.
    await waitFor(async () => !JSON.parse(await fs.readFile(registryFile, "utf8"))[ctx.sessionID].runs.gone)
    const after = JSON.parse(await fs.readFile(registryFile, "utf8"))
    expect(Object.keys(after[ctx.sessionID].runs)).toEqual(["kept", "far"])
    expect(after[ctx.sessionID].current).toBe("kept")
    expect(j(await call("design_list", {})).runs.map((r: any) => r.slug)).toEqual(["kept"])
    expect(j(await call("design_status", {})).slug).toBe("kept")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("the notice file is rotated instead of growing without bound", async () => {
  const { dir, hooks, call } = await harness()
  try {
    const file = path.join(dataHome, "opencode-crucible", "notifications.jsonl")
    await fs.mkdir(path.dirname(file), { recursive: true })
    // Just under the cap, so the next notice tips it over.
    await fs.writeFile(file, JSON.stringify({ at: "t", dir, message: "history", variant: "info" }) + "\n" + " ".repeat(1024 * 1024 - 80))
    await readyRun(call, "rot")
    await call("design_stop", { slug: "rot" }) // a terminal phase raises a toast
    const kept = await fs.readFile(`${file}.1`, "utf8")
    expect(kept).toContain("history")
    const fresh = (await fs.readFile(file, "utf8")).trim().split("\n")
    expect(fresh.length).toBe(1)
    expect(JSON.parse(fresh[0]).message).toContain("Crucible rot: stopped")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("the plugin names a session only when the user has not named it", async () => {
  const own = await harness({}, { sessionTitle: "Payment gateway, take 2" })
  const plain = await harness()
  try {
    for (const h of [own, plain]) {
      await readyRun(h.call, "t")
      await h.call("design_dispatch", { slug: "t" })
    }
    expect(own.client.updates.filter((u: any) => u.title)).toHaveLength(0)
    const titled = plain.client.updates.filter((u: any) => u.title)
    expect(titled.length).toBeGreaterThan(0)
    expect(titled.every((u: any) => String(u.title).startsWith("Crucible:"))).toBe(true)
  } finally {
    for (const h of [own, plain]) {
      await h.hooks.dispose?.()
      await fs.rm(h.dir, { recursive: true, force: true })
    }
  }
})

test("a permission reply that arrives with its ask still releases the watchdog", async () => {
  const { dir, client, hooks, call, pushEvent } = await harness({ watchdogSweepMs: 20 })
  try {
    await readyRun(call, "samebatch", { shell_policy: "ask", watchdog_ms: 50 })
    await call("design_dispatch", { slug: "samebatch" })
    const child = (await readState(dir, "samebatch")).dispatch.child_session_id
    // Same batch: the ask is queued, and the reply must not overtake it.
    pushEvent(asked(child))
    pushEvent({ type: "permission.replied", data: { sessionID: child, requestID: "per_1", reply: "once" } })
    await sleep(40)
    await drainEvents()
    // The turn is silent and no longer waiting on the user, so the watchdog does its job.
    await waitFor(() => client.aborts.length >= 1)
    expect(client.aborts.length).toBeGreaterThanOrEqual(1)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a refused tool call leaves a trace in the run's refusal log", async () => {
  const { dir, hooks, call, callAs, emit, j } = await harness()
  try {
    await readyRun(call, "refus")
    await call("design_dispatch", { slug: "refus" })
    const architect = (await readState(dir, "refus")).dispatch.child_session_id
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const falsifier = (await readState(dir, "refus")).dispatch.child_session_id
    // A Falsifier citing a requirement that does not exist.
    const bad = JSON.parse(findingsVerdict(1, ["F-001"]))
    bad.findings[0].requirement_ids = ["R-999"]
    expect(j(await callAs(falsifier)("design_submit_verdict", { slug: "refus", verdict_json: JSON.stringify(bad) })).ok).toBe(false)
    // A Referee call refused as a result, and one refused by an error.
    expect(j(await call("design_resume", { slug: "refus" })).ok).toBe(false)
    await expect(call("design_begin_round", { slug: "refus" })).rejects.toThrow("Illegal transition")
    // A call naming a run that does not exist is refused, but logs nothing: no run to attach it to.
    await expect(call("design_stop", { slug: "no-such-run" })).rejects.toThrow("No run state found")
    expect(existsSync(path.join(dir, "docs", "design", "no-such-run"))).toBe(false)

    const file = path.join(dir, "docs", "design", "refus", ".crucible", "refusals.jsonl")
    const log = (await fs.readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(log.map((r: any) => [r.tool, r.role, r.phase])).toEqual([
      ["design_submit_verdict", "falsifier", "falsifying"],
      ["design_resume", "referee", "falsifying"],
      ["design_begin_round", "referee", "falsifying"],
    ])
    expect(log[0]).toMatchObject({ round: 1, session: falsifier })
    expect(log[0].error).toContain("cites requirement 'R-999'")
    expect(String(log[0].input.verdict_json)).toContain("R-999")
    expect(log[1].error).toBe("Run is not paused or terminal.")
    expect(log[2].error).toContain("Illegal transition")
    // design_status reports the friction, and a call that succeeds adds nothing.
    const status = j(await call("design_status", { slug: "refus" }))
    expect(status.refusals).toMatchObject({ count: 3, by_tool: { design_submit_verdict: 1, design_resume: 1, design_begin_round: 1 } })
    expect(status.refusals.recent.at(-1).error).toContain("Illegal transition")
    expect(j(await call("design_status", { slug: "refus" })).refusals.count).toBe(3)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a status print after a pipe recovers the pipe's status, so the record stays suspect", async () => {
  const { dir, hooks, call, callAs, emit, j } = await harness()
  try {
    await readyRun(call, "launder")
    await call("design_dispatch", { slug: "launder" })
    const architect = (await readState(dir, "launder")).dispatch.child_session_id
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const falsifier = (await readState(dir, "launder")).dispatch.child_session_id
    const run = async (command: string, output: string, exit: number) => {
      await hooks.toolAfter({ tool: "shell", sessionID: falsifier, id: Math.random().toString(36).slice(2), input: { command }, status: "completed", result: { output, metadata: { exit } } })
    }
    // The Falsifier pipes a failing check through head and prints `$?`: head's 0, not cargo's 101.
    await run(`cargo test 2>&1 | head -50; echo "exit=$?"`, "Compiling x\nexit=0\n", 0)
    const laundered = j(await callAs(falsifier)("design_record_evidence", { class: "executable", command: `cargo test 2>&1 | head -50; echo "exit=$?"` }))
    expect(laundered.ok).toBe(true)
    expect(laundered.exit_code_recovered).toBeUndefined()
    expect(laundered.suspect).toContain("pipe")
    // A no-match grep is absence evidence: nothing printed, exit 1, and it records.
    await run("grep -q 'Retry-After' 03-architecture.md", "", 1)
    const absent = j(await callAs(falsifier)("design_record_evidence", { class: "executable", command: "grep -q 'Retry-After' 03-architecture.md" }))
    expect(absent).toMatchObject({ ok: true, captured: true, exit_code: 1, suspect: null })
    // Typed-in evidence with no output is still refused.
    expect(j(await call("design_record_evidence", { slug: "launder", class: "executable", command: "true", output: "", exit_code: 1 })).ok).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("the allow policy opens directories, not the blocklist", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "open", { shell_policy: "allow" })
    await call("design_dispatch", { slug: "open" })
    const architect = (await readState(dir, "open")).dispatch.child_session_id
    const evaluate = async (action: string, resources: string[]) => {
      const event: any = { action, sessionID: architect, resources, effect: "allow" }
      await hooks.permissionEvaluate(event)
      return event
    }
    // Writes anywhere in the project, as the policy's description promises.
    expect((await evaluate("edit", ["src/notes.md"])).effect).toBe("allow")
    expect((await evaluate("edit", ["/etc/hosts"])).effect).toBe("allow")
    // But never the plugin's state, and the Falsifier still never edits the design.
    expect((await evaluate("edit", ["docs/design/open/.crucible/state.json"])).effect).toBe("deny")
    expect((await evaluate("edit", ["docs/design/other/.crucible/state.json"])).effect).toBe("deny")
    // And the blocklist still holds, with the reason named.
    for (const cmd of ["rm -rf /", "git push", "shutdown -h now", "sudo -u root reboot", "rm -rf ../../.git"]) {
      const event = await evaluate("shell", [cmd])
      expect(event.effect).toBe("deny")
      expect(event.message).toContain("Crucible guard")
    }
    expect((await evaluate("shell", ["git status"])).effect).toBe("allow")
    // Read-only commands that mention .git as a path run (two of these were refused in a live run).
    for (const cmd of ["find . -path ./.git -prune -o -type f -print | sort", "ls .git hooks", "git log -p"]) {
      expect((await evaluate("shell", [cmd])).effect).toBe("allow")
    }
    expect(j(await call("design_config", { slug: "open" })).config.shellPolicy).toBe("allow")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("resuming a run whose Architect stalled returns to the Architect; the blocker cannot be skipped", async () => {
  const { dir, hooks, call, callAs, emit, j } = await harness()
  try {
    await readyRun(call, "stalled")
    await call("design_dispatch", { slug: "stalled" })
    const architect = (await readState(dir, "stalled")).dispatch.child_session_id
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    // Round 1 (begun by the loop): a verified blocker; the Falsifier's turn ends, so the Architect is dispatched.
    const falsifier = (await readState(dir, "stalled")).dispatch.child_session_id
    const v = JSON.parse(findingsVerdict(1, ["F-001"]))
    v.findings[0].severity = "blocker"
    await call("design_submit_verdict", { slug: "stalled", verdict_json: JSON.stringify(v) })
    await emit({ type: "session.idle", data: { sessionID: falsifier } })
    expect((await readState(dir, "stalled")).dispatch.role).toBe("architect")
    // The Architect's turn ends twice without answering.
    for (let i = 0; i < 2; i++) {
      await emit({ type: "session.status", data: { sessionID: architect, status: { type: "busy" } } })
      await emit({ type: "session.idle", data: { sessionID: architect } })
    }
    expect(await readState(dir, "stalled")).toMatchObject({ phase: "no_progress", stop_reason: "dispatch_stalled", stopped_from: "responding" })
    // Resuming returns to the answer the Architect still owes, not to a fresh Falsifier round.
    await call("design_resume", { slug: "stalled" })
    const st = await readState(dir, "stalled")
    expect(st.phase).toBe("responding")
    expect(st.dispatch.role).toBe("architect")
    expect(st.open_findings[0]).toMatchObject({ id: "F-001", status: "binding", disposition: null })
    const silent = j(await call("design_respond", { slug: "stalled", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) }))
    expect(silent.error).toContain("no disposition for 'F-001'")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("every citation is checked: constraints, subsystems, claimed changes, files without an extension", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await readyRun(call, "cites2")
    await call("design_respond", { slug: "cites2", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "cites2" })
    const citing = (over: any) => JSON.stringify({ ...JSON.parse(findingsVerdict(1, ["F-001"])), findings: [{ ...JSON.parse(findingsVerdict(1, ["F-001"])).findings[0], ...over }] })
    // The constraints document defines C-001 only: an invented id is refused, the real one passes.
    await fs.writeFile(path.join(dir, "docs", "design", "cites2", "02-constraints-assumptions.md"), "# Constraints\n\n- C-001: no external calls on the request path\n")
    expect(j(await call("design_submit_verdict", { slug: "cites2", verdict_json: citing({ requirement_ids: [], constraint_ref: "C-999" }) })).error).toContain("cites constraint 'C-999'")
    expect(j(await call("design_submit_verdict", { slug: "cites2", verdict_json: citing({ subsystem_ref: "svc" }) })).error).toContain("it is not a decompose root")
    // A real file without an extension resolves.
    await fs.writeFile(path.join(dir, "Makefile"), "test:\n\ttrue\n")
    await fs.writeFile(path.join(dir, "Dockerfile"), "FROM scratch\n")
    expect(j(await call("design_submit_verdict", { slug: "cites2", verdict_json: citing({ requirement_ids: [], constraint_ref: "C-001", artifact_ref: "Makefile#test target; Dockerfile" }) })).ok).toBe(true)
    // What the Architect says it changed must exist.
    const respond = (artifact_change?: string) =>
      call("design_respond", { slug: "cites2", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [{ finding_id: "F-001", disposition: "fix", rationale: "r", ...(artifact_change ? { artifact_change } : {}) }] }) })
    expect(j(await respond("no-such-file.md#x")).error).toContain("'no-such-file.md#x', which names no existing file")
    expect(j(await respond("03-architecture.md#a, 04-decisions.md#b")).ok).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a dispatched agent reads only its own run's hand-off and status", async () => {
  const { dir, hooks, call, callAs, emit, j } = await harness()
  try {
    await readyRun(call, "mine")
    await readyRun(call, "theirs")
    await call("design_dispatch", { slug: "mine" })
    const architect = (await readState(dir, "mine")).dispatch.child_session_id
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const falsifier = (await readState(dir, "mine")).dispatch.child_session_id
    const asFalsifier = callAs(falsifier)
    // Its own run, in its own role.
    expect(j(await asFalsifier("design_get_context", { slug: "mine" }))).toMatchObject({ slug: "mine", role: "falsifier" })
    expect(j(await asFalsifier("design_status", { slug: "mine" })).slug).toBe("mine")
    // Another run's hand-off, even asked for as the Architect: refused, so no decisions leak.
    await expect(asFalsifier("design_get_context", { slug: "theirs", role: "architect" })).rejects.toThrow("The falsifier of run 'mine' cannot act on run 'theirs'")
    await expect(asFalsifier("design_status", { slug: "theirs" })).rejects.toThrow("cannot act on run")
    // The Referee is not a dispatched agent and reads either.
    expect(j(await call("design_status", { slug: "theirs" })).slug).toBe("theirs")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("the plugin's own guard denials are in the refusal log", async () => {
  const { dir, hooks, call, emit, j } = await harness()
  try {
    await readyRun(call, "guards")
    await call("design_dispatch", { slug: "guards" })
    const architect = (await readState(dir, "guards")).dispatch.child_session_id
    const evaluate = async (action: string, resources: string[]) => {
      const event: any = { action, sessionID: architect, resources, effect: "allow" }
      await hooks.permissionEvaluate(event)
      return event
    }
    // A blocked command, a file outside the run, and an auto-rejected permission prompt.
    expect((await evaluate("shell", ["git push"])).effect).toBe("deny")
    expect((await evaluate("edit", ["src/main.ts"])).effect).toBe("deny")
    await emit({ type: "permission.asked", data: { id: "per_1", sessionID: architect, action: "external_directory", resources: ["/etc"] } })
    const log = (await fs.readFile(path.join(dir, "docs", "design", "guards", ".crucible", "refusals.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(log.map((r: any) => [r.tool, r.role])).toEqual([
      ["shell", "architect"],
      ["edit", "architect"],
      ["permission:external_directory", "architect"],
    ])
    expect(log[0].error).toContain("repository-changing git command")
    expect(log[0].input.command).toBe("git push")
    expect(log[1].input.file).toBe("src/main.ts")
    // Reported with the rest, under the tool the agent was using.
    const status = j(await call("design_status", { slug: "guards" }))
    expect(status.refusals).toMatchObject({ count: 3, by_tool: { shell: 1, edit: 1, "permission:external_directory": 1 } })
    // A command that passes logs nothing.
    expect((await evaluate("shell", ["git status"])).effect).toBe("allow")
    expect(j(await call("design_status", { slug: "guards" })).refusals.count).toBe(3)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("disposing an old plugin instance leaves a newer instance's options for that worktree intact", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "crucible-work-"))
  const older = await harness({ watchdogMs: 111_000 }, {}, dir)
  const newer = await harness({ watchdogMs: 222_000 }, {}, dir)
  try {
    // A reload can dispose the old instance after the new one has registered.
    await older.hooks.dispose?.()
    await readyRun(newer.call, "reload")
    await newer.call("design_dispatch", { slug: "reload" })
    expect((await readState(dir, "reload")).dispatch.watchdog_ms).toBe(222_000)
  } finally {
    await newer.hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a turn's end releases what was captured for it, including a shell call that never finished", async () => {
  const { dir, hooks, call, callAs, emit } = await harness()
  try {
    await readyRun(call, "captured")
    await call("design_dispatch", { slug: "captured" })
    const architect = (await readState(dir, "captured")).dispatch.child_session_id
    // A shell call starts (its original command is kept) and never reports back.
    await hooks.toolBefore({ tool: "shell", sessionID: architect, id: "unfinished", input: { command: "ls" } })
    expect([...shellOriginals.keys()].some((key) => key.startsWith(`${architect}\u0000`))).toBe(true)
    await callAs(architect)("design_respond", { response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    expect([...shellOriginals.keys()].some((key) => key.startsWith(`${architect}\u0000`))).toBe(false)
    expect(shellRuns.has(architect)).toBe(false)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a compaction's idle in the middle of a turn is not read as the turn ending", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "compact")
    await call("design_dispatch", { slug: "compact" })
    const architect = (await readState(dir, "compact")).dispatch.child_session_id
    await emit({ type: "session.status", data: { sessionID: architect, status: { type: "busy" } } })
    const prompts = client.prompts.length
    // The host's event names (session.compaction.*), not the `session.compacted` the plugin used to listen for.
    await emit({ type: "session.compaction.started", data: { sessionID: architect, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: {} })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const st = await readState(dir, "compact")
    expect(st.dispatch?.child_session_id).toBe(architect) // still the same turn
    expect(st.stall_count).toBe(0)
    expect(client.prompts.length).toBe(prompts) // and nobody was re-prompted
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("every shell command of a dispatched agent is noted with its own exit status", async () => {
  const { dir, hooks, call, ctx, j } = await harness()
  try {
    await readyRun(call, "trace")
    await call("design_dispatch", { slug: "trace" })
    const first = await readState(dir, "trace")
    const architect = first.dispatch.child_session_id
    const ran = (sessionID: string, id: string, command: string, output: string, exit: number) =>
      hooks.toolAfter({ tool: "shell", sessionID, id, input: { command }, status: "completed", result: { output, metadata: { exit } } })
    // The shapes seen in real runs: a failing suite piped through tail (exit 0), a trailing echo, an honest failure, an absent match.
    await ran(architect, "a", "python3 -m unittest -v 2>&1 | tail -20", "FAILED (errors=1)\n", 0)
    await ran(architect, "b", "pytest -q; echo done", "ok", 0)
    await ran(architect, "c", "python3 /tmp/opencode/crucible/trace/probe.py", "assertion failed", 1)
    await ran(architect, "d", "grep -q 'Retry-After' 03-architecture.md", "", 1)
    // The Referee's own commands are not a dispatched agent's: nothing is noted for them.
    await ran(ctx.sessionID, "r", "ls", "x", 0)
    const file = path.join(dir, "docs", "design", "trace", ".crucible", "commands.jsonl")
    const trace = (await fs.readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(trace.map((t) => [t.role, t.round, t.exit, !!t.problem])).toEqual([
      ["architect", 0, 0, true],
      ["architect", 0, 0, true],
      ["architect", 0, 1, false],
      ["architect", 0, 1, false],
    ])
    expect(trace.every((t) => t.session === architect && t.turn === first.dispatch.attempt_id)).toBe(true)
    expect(trace[0].command).toBe("python3 -m unittest -v 2>&1 | tail -20")
    expect(trace[0].problem).toContain("pipe")
    expect(trace[1].problem).toContain("masks")
    // Metadata only: no output is kept.
    expect(trace.some((t) => "output" in t || "output_preview" in t)).toBe(false)
    expect(trace[3]).toMatchObject({ exit: 1, output_bytes: 0 })
    expect(j(await call("design_status", { slug: "trace" })).command_trace).toEqual({ count: 4, flagged: 2 })
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an agent's next dispatch says what its last turn ran with a misleading exit status", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "nudge")
    await call("design_dispatch", { slug: "nudge" })
    const architect = (await readState(dir, "nudge")).dispatch.child_session_id
    // Nothing has run yet: nothing to say.
    expect(promptText(client.prompts.at(-1))).not.toContain("LAST TURN")
    await emit({ type: "session.status", data: { sessionID: architect, status: { type: "busy" } } })
    const ran = (id: string, command: string, output: string, exit: number) =>
      hooks.toolAfter({ tool: "shell", sessionID: architect, id, input: { command }, status: "completed", result: { output, metadata: { exit } } })
    await ran("a", "python3 -m unittest -v 2>&1 | tail -20", "FAILED (errors=1)\n", 0)
    await ran("b", "ls", "x", 0)
    // The turn ends without the terminal tool, so the same agent is dispatched again.
    await emit({ type: "session.idle", data: { sessionID: architect } })
    const last = promptText(client.prompts.at(-1))
    expect(last).toContain("LAST TURN, 1 of the commands you ran")
    expect(last).toContain("python3 -m unittest -v")
    expect(last).toContain("record it with design_record_evidence")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("interrupting a dispatched agent's session pauses its run instead of restarting the agent", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "intr")
    await call("design_dispatch", { slug: "intr" })
    const architect = (await readState(dir, "intr")).dispatch.child_session_id
    const prompts = client.prompts.length
    await emit({ type: "session.status", data: { sessionID: architect, status: { type: "busy" } } })
    await emit({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: architect, reason: "user" } })
    // The idle that follows the interrupt restarts nothing (it used to be read as a stall).
    await emit({ type: "session.idle", data: { sessionID: architect } })
    expect(await readState(dir, "intr")).toMatchObject({ paused: true, paused_reason: "user_interrupt", dispatch: null })
    expect(client.prompts.length).toBe(prompts)
    const notices = (await fs.readFile(path.join(dataHome, "opencode-crucible", "notifications.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(notices.some((n) => n.dir === dir && String(n.message).includes("you interrupted the architect"))).toBe(true)
    // Resuming continues the agent, told that its turn ended early.
    await call("design_resume", { slug: "intr" })
    const st = await readState(dir, "intr")
    expect(st.paused).toBe(false)
    expect(st.dispatch.role).toBe("architect")
    expect(promptText(client.prompts.at(-1))).toContain("ended without calling design_respond")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("the host's own inactivity timeout is handled like the watchdog: one retry, then no_progress", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "hosttimeout")
    await call("design_dispatch", { slug: "hosttimeout" })
    const architect = (await readState(dir, "hosttimeout")).dispatch.child_session_id
    await emit({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: architect, reason: "inactivity" } })
    let st = await readState(dir, "hosttimeout")
    expect(st.dispatch).toMatchObject({ role: "architect", retries: 1 })
    expect(st.paused).toBe(false)
    expect(promptText(client.prompts.at(-1))).toContain("Your previous attempt was interrupted")
    await emit({ type: "session.status", data: { sessionID: architect, status: { type: "busy" } } })
    await emit({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: architect, reason: "inactivity" } })
    st = await readState(dir, "hosttimeout")
    expect(st).toMatchObject({ phase: "no_progress", stop_reason: "inactivity_timeout", dispatch: null })
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("interruptions that are not the user's leave the run alone: a superseded attempt, a shutting-down host, a late report, an unknown reason", async () => {
  const { dir, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "notmine")
    await call("design_dispatch", { slug: "notmine" })
    const first = (await readState(dir, "notmine")).dispatch
    for (const reason of ["superseded", "shutdown", "", "something-new"]) {
      await emit({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: first.child_session_id, reason } })
      expect(await readState(dir, "notmine")).toMatchObject({ paused: false, dispatch: { attempt_id: first.attempt_id } })
    }
    // A late report of an earlier attempt's interruption does not touch its replacement.
    await call("design_pause", { slug: "notmine" })
    await call("design_resume", { slug: "notmine" })
    const fresh = (await readState(dir, "notmine")).dispatch
    expect(fresh.attempt_id).not.toBe(first.attempt_id)
    expect(fresh.child_session_id).toBe(first.child_session_id)
    await emit({ type: "session.execution.interrupted", created: Date.parse(first.started_at), data: { sessionID: fresh.child_session_id, reason: "user" } })
    expect(await readState(dir, "notmine")).toMatchObject({ paused: false, dispatch: { attempt_id: fresh.attempt_id } })
    // The control: the same event with the user's reason, on this attempt, pauses the run.
    await emit({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: fresh.child_session_id, reason: "user" } })
    expect(await readState(dir, "notmine")).toMatchObject({ paused: true, paused_reason: "user_interrupt" })
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a permission prompt an unattended run rejects does not leave the watchdog paused", async () => {
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "rejected")
    await call("design_dispatch", { slug: "rejected" })
    const child = (await readState(dir, "rejected")).dispatch.child_session_id
    const { watchdogs } = await import("../src/server/state")
    await emit(asked(child))
    // The prompt was refused with feedback (the agent's turn goes on), so the turn is being watched again.
    expect(client.rejects.length).toBe(1)
    expect(watchdogs.get(child)?.pending.size).toBe(0)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a report older than the dispatch in flight is the earlier turn's: a duplicate failure does not end the retry, a stale idle does not re-drive it", async () => {
  // Found by an independent review: handlers matched a report to a dispatch by session id alone, and
  // one child session serves every turn of a role, so the same failure delivered twice ended the
  // retry the first delivery had just started.
  // The host reports the child as running, so the recovery sweep leaves this turn alone on a slow machine.
  let running: Record<string, any> = {}
  const { dir, client, hooks, call, emit } = await harness({}, { status: () => running })
  try {
    await readyRun(call, "late")
    await call("design_dispatch", { slug: "late" })
    const child = (await readState(dir, "late")).dispatch.child_session_id
    running = { [child]: {} }
    const first = Date.now()
    await emit({ type: "session.execution.failed", created: first, data: { sessionID: child, error: { type: "unknown", message: "overloaded" } } })
    let st = await readState(dir, "late")
    expect(st.dispatch).toMatchObject({ role: "architect", retries: 1 })
    expect(client.prompts.length).toBe(2)
    const attempt = st.dispatch.attempt_id
    // The same failure, delivered again.
    await emit({ type: "session.execution.failed", created: first, data: { sessionID: child, error: { type: "unknown", message: "overloaded" } } })
    st = await readState(dir, "late")
    expect(st.phase).toBe("designing")
    expect(st.dispatch?.attempt_id).toBe(attempt)
    // The aborted turn's idle, arriving once the retry is under way. The retry has shown activity,
    // so nothing but the report's age tells it from this turn's own end.
    await emit({ type: "session.status", data: { sessionID: child, status: { type: "busy" } } })
    await emit({ type: "session.idle", created: first, data: { sessionID: child } })
    st = await readState(dir, "late")
    expect(st.dispatch?.attempt_id).toBe(attempt)
    expect(st.stall_count).toBe(0)
    expect(client.prompts.length).toBe(2)
    // The control: the turn's own idle is read as the turn ending, and re-drives it.
    await emit({ type: "session.idle", data: { sessionID: child } })
    st = await readState(dir, "late")
    expect(st.stall_count).toBe(1)
    expect(st.dispatch?.attempt_id).not.toBe(attempt)
    expect(client.prompts.length).toBe(3)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a child of a root that became terminal is not re-driven by its own idle, and is not resumed alone", async () => {
  // Found by an independent review: recovery knew it, the live path did not.
  const { dir, client, hooks, call, emit, j } = await harness()
  try {
    await call("design_start", { system: "Pair", brief: "b", slug: "pair", mode: "fast", decompose: true, max_parallel: 2 })
    await call("design_add_requirement", { slug: "pair", text: "System req", priority: "must" })
    await call("design_confirm_requirements", { slug: "pair" })
    await call("design_respond", { slug: "pair", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "pair" })
    await call("design_submit_verdict", { slug: "pair", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "pair", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    const reqs = (ns: string) => [{ id: `${ns}-R-001`, text: "subsystem req", priority: "must", system_reqs: ["R-001"] }]
    const manifest = {
      system_slug: "pair",
      version: 1,
      max_parallel: 2,
      subsystems: ["a", "b"].map((name) => ({ name, namespace: name.toUpperCase(), title: name, required: true, depends_on: [], domains: [], mode: "fast", requirements: reqs(name.toUpperCase()), provides: [], requires: [] })),
      interfaces: [],
      traceability: [{ system_req: "R-001", subsystems: ["a", "b"], subsystem_reqs: ["A-R-001", "B-R-001"] }],
    }
    expect(j(await call("design_decompose", { slug: "pair", decomposition_json: JSON.stringify(manifest) })).ok).toBe(true)
    const b = (await readState(dir, "pair--b")).dispatch
    expect((await readState(dir, "pair--a")).dispatch).toBeTruthy()
    expect(b).toBeTruthy()
    // One required child stops: the root is terminal while its sibling's turn is still in flight.
    await call("design_stop", { slug: "pair--a" })
    expect((await readState(dir, "pair")).phase).toBe("blocked")
    const prompts = client.prompts.length
    // The sibling's turn is a real one: it has shown activity, and now it ends.
    await emit({ type: "session.status", data: { sessionID: b.child_session_id, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: b.child_session_id } })
    const after = await readState(dir, "pair--b")
    expect(after).toMatchObject({ phase: "stopped", stop_reason: "parent_terminal", dispatch: null })
    expect(client.prompts.length).toBe(prompts)
    const resumed = j(await call("design_resume", { slug: "pair--b" }))
    expect(resumed.ok).toBe(false)
    expect(resumed.error).toContain("resume the root instead")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("the edit guard decides on the file reached: a hardlink to the state, a symlink to a design artifact, and a differently cased .CRUCIBLE are all refused", async () => {
  // Found by an independent review: the guard compared path strings, so `ln .crucible/state.json
  // notes.md` then an edit of notes.md wrote the run's state.
  const { dir, hooks, call, emit } = await harness()
  const decide = async (sessionID: string, file: string) => {
    const event: any = { action: "edit", sessionID: childOf, resources: [file], effect: "allow" }
    await hooks.permissionEvaluate(event)
    return event as { effect: string; message?: string }
  }
  let childOf = ""
  try {
    await readyRun(call, "alias")
    await call("design_dispatch", { slug: "alias" })
    childOf = (await readState(dir, "alias")).dispatch.child_session_id
    const runDir = path.join(dir, "docs", "design", "alias")
    const inside = (name: string) => path.join(runDir, name)
    await fs.writeFile(inside("03-architecture.md"), "# design\n")
    await fs.link(inside(".crucible/state.json"), inside("notes.md"))
    const linked = await decide(childOf, inside("notes.md"))
    expect(linked.effect).toBe("deny")
    expect(linked.message).toContain("another name for")
    expect(linked.message).toContain(".crucible")
    const cased = await decide(childOf, inside(".CRUCIBLE/state.json"))
    expect(cased.effect).toBe("deny")
    const direct = await decide(childOf, inside(".crucible/state.json"))
    expect(direct.effect).toBe("deny")
    expect(direct.message).not.toContain("another name")
    // The controls: the design itself, a new file, and the scratch directory are the agent's to write.
    expect((await decide(childOf, inside("03-architecture.md"))).effect).toBe("allow")
    expect((await decide(childOf, inside("04-decisions.md"))).effect).toBe("allow")
    expect((await decide(childOf, path.join(os.tmpdir(), "opencode", "crucible", "alias", "x.txt"))).effect).toBe("allow")
    await fs.rm(inside("notes.md"), { force: true })

    // The Falsifier's rule, reached through a symlink: notes.txt is 03-architecture.md under another
    // name. The Architect's turn ends with a design in place, so the loop moves on to the Falsifier.
    await call("design_respond", { slug: "alias", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.status", data: { sessionID: childOf, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: childOf } })
    const falsifier = (await readState(dir, "alias")).dispatch
    expect(falsifier.role).toBe("falsifier")
    childOf = falsifier.child_session_id
    await fs.symlink(inside("03-architecture.md"), inside("notes.txt"))
    const viaLink = await decide(childOf, inside("notes.txt"))
    expect(viaLink.effect).toBe("deny")
    expect(viaLink.message).toContain("another name for the design artifact")
    // A file of its own is still allowed.
    await fs.rm(inside("notes.txt"), { force: true })
    await fs.writeFile(inside("notes.txt"), "own\n")
    expect((await decide(childOf, inside("notes.txt"))).effect).toBe("allow")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("the plugin's per-run scratch lives under the tests' own temporary root, not the shared one", async () => {
  // Every run of the suite used to leave its scratch directories in the system temp directory.
  const { runScratch } = await import("../src/server/guards")
  const { dir, hooks, call } = await harness()
  try {
    await readyRun(call, "tidy")
    await call("design_dispatch", { slug: "tidy" })
    expect(runScratch("tidy").startsWith(tmpRoot)).toBe(true)
    expect(existsSync(runScratch("tidy"))).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a run whose state file is damaged is listed as damaged, said so by every tool, and never written over", async () => {
  // An independent review showed a run vanishing from every listing when its state file could not
  // be parsed: the file was renamed away on the first read.
  const { dir, hooks, call, j } = await harness()
  const errorOf = async (name: string, args: any) => {
    try {
      await call(name, args)
      return ""
    } catch (e: any) {
      return String(e?.message || e)
    }
  }
  try {
    await readyRun(call, "hurt")
    await readyRun(call, "whole")
    const file = path.join(dir, "docs", "design", "hurt", ".crucible", "state.json")
    const bytes = "{ this is no longer json"
    await fs.writeFile(file, bytes)
    // Listed, with the reason, and not dropped.
    const list = j(await call("design_list", {}))
    expect(list.runs.map((r: any) => r.slug).sort()).toEqual(["hurt", "whole"])
    expect(list.runs.find((r: any) => r.slug === "hurt")).toMatchObject({ slug: "hurt", damaged: true })
    expect(list.runs.find((r: any) => r.slug === "hurt").reason).toContain("not valid JSON")
    // Every tool that needs the state says what is wrong with the file.
    for (const [name, args] of [["design_status", { slug: "hurt" }], ["design_dispatch", { slug: "hurt" }], ["design_pause", { slug: "hurt" }], ["design_config", { slug: "hurt" }]] as const) {
      expect(await errorOf(name, args)).toContain("state of run 'hurt' is damaged")
    }
    // Nothing is started over it, and it is exactly as it was found.
    const again = j(await call("design_start", { system: "Again", brief: "b", slug: "hurt" }))
    expect(again.ok).toBe(false)
    expect(again.error).toContain("damaged state file")
    expect(await fs.readFile(file, "utf8")).toBe(bytes)
    expect((await fs.readdir(path.dirname(file))).filter((n) => n.startsWith("state.json"))).toEqual(["state.json"])
    // An empty file is damaged too.
    await fs.writeFile(file, "")
    expect(j(await call("design_list", {})).runs.find((r: any) => r.slug === "hurt").reason).toBe("the file is empty")
    // Moved aside, the slug is free again; the healthy run was never touched.
    await fs.rename(file, `${file}.corrupt`)
    expect(j(await call("design_start", { system: "Again", brief: "b", slug: "hurt" })).ok).toBe(true)
    expect(j(await call("design_status", { slug: "whole" })).slug).toBe("whole")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("decomposition creates no subsystem over a damaged state file", async () => {
  const { dir, hooks, call } = await harness()
  try {
    await call("design_start", { system: "Pair", brief: "b", slug: "pairdmg", mode: "fast", decompose: true, max_parallel: 2 })
    await call("design_add_requirement", { slug: "pairdmg", text: "System req", priority: "must" })
    await call("design_confirm_requirements", { slug: "pairdmg" })
    await call("design_respond", { slug: "pairdmg", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "pairdmg" })
    await call("design_submit_verdict", { slug: "pairdmg", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "pairdmg", response_json: JSON.stringify({ round: 1, design_revision: "v2", responses: [] }) })
    expect((await readState(dir, "pairdmg")).phase).toBe("awaiting_decomposition")
    // A subsystem run's state file that cannot be read already sits where the manifest would put it.
    const file = path.join(dir, "docs", "design", "pairdmg--a", ".crucible", "state.json")
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, "{ no longer")
    const manifest = {
      system_slug: "pairdmg",
      version: 1,
      max_parallel: 2,
      subsystems: ["a", "b"].map((name) => ({ name, namespace: name.toUpperCase(), title: name, required: true, depends_on: [], domains: [], mode: "fast", requirements: [{ id: `${name.toUpperCase()}-R-001`, text: "subsystem req", priority: "must", system_reqs: ["R-001"] }], provides: [], requires: [] })),
      interfaces: [],
      traceability: [{ system_req: "R-001", subsystems: ["a", "b"], subsystem_reqs: ["A-R-001", "B-R-001"] }],
    }
    let error = ""
    try {
      await call("design_decompose", { slug: "pairdmg", decomposition_json: JSON.stringify(manifest) })
    } catch (e: any) {
      error = String(e?.message || e)
    }
    expect(error).toContain("Subsystem run 'pairdmg--a' has a damaged state file")
    expect(await fs.readFile(file, "utf8")).toBe("{ no longer")
    expect(existsSync(path.join(dir, "docs", "design", "pairdmg--b"))).toBe(false)
    expect((await readState(dir, "pairdmg")).subsystems).toEqual([])
    // Moved aside, the same manifest is ingested.
    await fs.rm(file)
    await call("design_decompose", { slug: "pairdmg", decomposition_json: JSON.stringify(manifest) })
    expect((await readState(dir, "pairdmg")).subsystems.map((s: any) => s.slug).sort()).toEqual(["pairdmg--a", "pairdmg--b"])
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a shell policy change reaches a session whose turn is in flight at once, and is not sent again", async () => {
  // Seen live: a run was switched from `ask` to `guarded` while the Falsifier's turn was under way.
  // The session kept the `ask` rules until its next dispatch, so the host went on asking, and the
  // plugin, reading the run as `guarded`, refused every ask: no shell for the rest of the turn.
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "livepolicy", { shell_policy: "ask" })
    await call("design_dispatch", { slug: "livepolicy" })
    const architect = (await readState(dir, "livepolicy")).dispatch.child_session_id
    const permUpdates = () => client.updates.filter((u: any) => u.permissions && u.sessionID === architect)
    expect(permUpdates().length).toBe(0)
    await call("design_config", { slug: "livepolicy", shell_policy: "guarded" })
    const ups = permUpdates()
    expect(ups.length).toBe(1)
    expect(hasRule(ups[0].permissions, "shell", "*", "allow")).toBe(true)
    expect(hasRule(ups[0].permissions, "external_directory", "*", "deny")).toBe(true)
    expect((await readState(dir, "livepolicy")).session_policy.architect).toBe("guarded")
    // The next dispatch of the same session does not send them again.
    await emit({ type: "session.status", data: { sessionID: architect, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: architect } })
    expect((await readState(dir, "livepolicy")).dispatch?.child_session_id).toBe(architect)
    expect(permUpdates().length).toBe(1)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a role's child that never completed a turn gets one fresh session before the run is given up", async () => {
  // From another machine: a child created from inside a convergence handler had none of the
  // plugin's tools, and every retry in it failed alike for seven hours while its siblings were fine.
  const { dir, client, hooks, call, emit } = await harness()
  try {
    await readyRun(call, "fresh")
    await call("design_dispatch", { slug: "fresh" })
    const a = (await readState(dir, "fresh")).dispatch.child_session_id
    // A first turn that ends without the tool call is nudged in the same session, as before.
    await emit({ type: "session.status", data: { sessionID: a, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: a } })
    let st = await readState(dir, "fresh")
    expect(st.dispatch.child_session_id).toBe(a)
    expect(st.stall_count).toBe(1)
    // The second replaces the session instead of retrying in it.
    await emit({ type: "session.status", data: { sessionID: a, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: a } })
    st = await readState(dir, "fresh")
    const b = st.dispatch.child_session_id
    expect(b).toBeTruthy()
    expect(b).not.toBe(a)
    expect(client.creates.length).toBe(2)
    expect(st.sessions.architect).toBe(b)
    expect(st.managed_sessions).not.toContain(a)
    expect(st.stall_count).toBe(0)
    expect(st.fresh_session.architect).toContain("two of its turns")
    // The fresh session gets the same two chances, and only then is the run given up.
    await emit({ type: "session.status", data: { sessionID: b, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: b } })
    expect((await readState(dir, "fresh")).phase).toBe("designing")
    await emit({ type: "session.status", data: { sessionID: b, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: b } })
    st = await readState(dir, "fresh")
    expect(st).toMatchObject({ phase: "no_progress", stop_reason: "dispatch_stalled" })
    expect(client.creates.length).toBe(2)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a child that has completed a turn is never replaced: two failed turns end the run", async () => {
  // Such a session's context is the role's memory of the design and of its own earlier turns.
  const { dir, client, hooks, call, callAs, emit } = await harness()
  try {
    await readyRun(call, "proven")
    await call("design_dispatch", { slug: "proven" })
    const a = (await readState(dir, "proven")).dispatch.child_session_id
    await callAs(a)("design_respond", { slug: "proven", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await emit({ type: "session.status", data: { sessionID: a, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: a } })
    let st = await readState(dir, "proven")
    expect(st.session_ok.architect).toBe(true)
    const f = st.dispatch.child_session_id
    expect(st.dispatch.role).toBe("falsifier")
    await callAs(f)("design_submit_verdict", { slug: "proven", verdict_json: findingsVerdict(1, ["F-1"]) })
    await emit({ type: "session.status", data: { sessionID: f, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: f } })
    st = await readState(dir, "proven")
    expect(st.session_ok.falsifier).toBe(true)
    expect(st.dispatch.role).toBe("architect")
    await callAs(a)("design_respond", { slug: "proven", response_json: JSON.stringify({ round: 1, responses: [{ finding_id: "F-1", disposition: "fix" }] }) })
    await emit({ type: "session.status", data: { sessionID: a, status: { type: "busy" } } })
    await emit({ type: "session.idle", data: { sessionID: a } })
    st = await readState(dir, "proven")
    expect(st.dispatch.role).toBe("falsifier")
    expect(st.dispatch.child_session_id).toBe(f)
    const creates = client.creates.length
    for (let i = 0; i < 2; i++) {
      await emit({ type: "session.status", data: { sessionID: f, status: { type: "busy" } } })
      await emit({ type: "session.idle", data: { sessionID: f } })
    }
    st = await readState(dir, "proven")
    expect(st).toMatchObject({ phase: "no_progress", stop_reason: "dispatch_stalled" })
    expect(client.creates.length).toBe(creates)
    expect(st.fresh_session).toBeUndefined()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("a child session created in another directory is refused: it would have none of the plugin's tools", async () => {
  // The host loads plugins per directory.
  const { dir, client, hooks, call } = await harness({}, { createdDirectory: "/elsewhere/entirely" })
  try {
    await readyRun(call, "elsewhere")
    await call("design_dispatch", { slug: "elsewhere" })
    // One more attempt, then the run ends with the cause as its reason: nothing is prompted.
    const st = await readState(dir, "elsewhere")
    expect(st).toMatchObject({ phase: "no_progress", dispatch: null })
    expect(st.stop_reason).toContain("was created in /elsewhere/entirely")
    expect(st.stop_reason).toContain("not in " + dir)
    expect(st.sessions.architect).toBeUndefined()
    expect(client.creates.length).toBe(2)
    expect(client.prompts.length).toBe(0)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30_000)

// A Referee about to write the constraints document read the plugin's source to learn how an id in
// it is recognized. Each step below is something an agent had no way to learn at runtime.
test("the constraints document: what the plugin recognizes is reported back at every step", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    const started = j(await call("design_start", { system: "ids", brief: "b", slug: "ids", mode: "fast", requirements: [{ text: "r" }] }))
    // Where the run lives, and how to write a constraint, before anything is written.
    expect(started.design_dir).toBe("docs/design/ids")
    expect(started.constraints).toMatchObject({ file: "docs/design/ids/02-constraints-assumptions.md", ids: [] })
    expect(started.constraints.format).toContain("starting a line with it")
    const file = path.join(dir, started.constraints.file)
    await fs.writeFile(file, "# Constraints\n\n- C-001: no external calls on the request path (payloads are UTF-8)\n- A-001: one region\n")
    // Whoever wrote the file reads back what the plugin made of it.
    const status = j(await call("design_status", { slug: "ids" }))
    expect(status.constraints).toEqual({ file: "docs/design/ids/02-constraints-assumptions.md", ids: ["C-001", "A-001"] })

    await call("design_confirm_requirements", { slug: "ids" })
    await call("design_respond", { slug: "ids", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "ids" })
    // The Falsifier is given the ids it may cite, and the design's size as it stands on disk.
    const handoff = j(await call("design_get_context", { slug: "ids", role: "falsifier" }))
    expect(handoff.constraints).toMatchObject({ file: "02-constraints-assumptions.md", ids: ["C-001", "A-001"] })
    const atRevision = (await readState(dir, "ids")).spec_lines
    expect(handoff.spec).toEqual({ lines: atRevision, budget: 400 })
    // The count is the files' own, not the last revision's: two lines added since are counted.
    await fs.appendFile(path.join(dir, "docs", "design", "ids", "03-architecture.md"), "one\ntwo\n")
    expect(j(await call("design_get_context", { slug: "ids", role: "architect" })).spec.lines).toBe(atRevision + 2)

    const base = JSON.parse(findingsVerdict(1, ["F-001"]))
    const verdict = (findings: any[], coverage: any = fullCov) => JSON.stringify({ ...base, findings, coverage })
    const one = (over: any) => ({ ...base.findings[0], ...over })
    // A refusal names what is accepted: the ids the document defines, the dimensions there are.
    const invented = j(await call("design_submit_verdict", { slug: "ids", verdict_json: verdict([one({ requirement_ids: [], constraint_ref: "C-002" })]) }))
    expect(invented.error).toBe("finding 'F-001' cites constraint 'C-002': 02-constraints-assumptions.md does not define 'C-002'. It defines C-001, A-001: cite one of those in constraint_ref, or cite a requirement with requirement_ids")
    const misnamed = j(await call("design_submit_verdict", { slug: "ids", verdict_json: verdict([], { ...fullCov, examined: ["reliability"] }) }))
    expect(misnamed.error).toContain("the dimension that covers it is 'failure'")
    // An accepted verdict says which findings the plugin did not take as submitted, and why.
    const accepted = j(
      await call("design_submit_verdict", {
        slug: "ids",
        verdict_json: verdict([
          one({ id: "F-001", requirement_ids: [], constraint_ref: "A-001" }),
          one({ id: "F-002", requirement_ids: [] }),
          one({ id: "F-003", evidence: { class: "executable", verification: "verified" } }),
        ]),
      }),
    )
    expect(accepted.ok).toBe(true)
    expect(accepted.notes.map((n: any) => [n.id, n.status])).toEqual([["F-002", "rejected_noise"], ["F-003", "plausible"]])
    expect(accepted.notes[1].note).toContain("downgraded: no recorded evidence artifact")
    // Nothing to say about a verdict taken as it was submitted.
    const st = await readState(dir, "ids")
    expect(st.open_findings.find((f: any) => f.id === "F-001").status).toBe("binding")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a subsystem's finding may cite its root's constraints", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await soloRoot(call, j, dir)
    await call("design_decompose", { slug: "solo", decomposition_json: JSON.stringify(soloManifest) })
    await fs.writeFile(path.join(dir, "docs", "design", "solo", "02-constraints-assumptions.md"), "- C-001: one region\n")
    await fs.writeFile(path.join(dir, "docs", "design", "solo--svc", "02-constraints-assumptions.md"), "- A-001: the queue is durable\n")
    await call("design_respond", { slug: "solo--svc", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "solo--svc" })
    expect(j(await call("design_get_context", { slug: "solo--svc", role: "falsifier" })).constraints.ids).toEqual(["A-001", "C-001"])
    const citing = (constraint_ref: string) => {
      const v = JSON.parse(findingsVerdict(1, ["F-001"]))
      v.findings[0] = { ...v.findings[0], requirement_ids: [], constraint_ref }
      return JSON.stringify(v)
    }
    expect(j(await call("design_submit_verdict", { slug: "solo--svc", verdict_json: citing("C-002") })).error).toContain("It defines A-001, C-001")
    expect(j(await call("design_submit_verdict", { slug: "solo--svc", verdict_json: citing("C-001") })).ok).toBe(true)
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("requirements added out of order land in id order, and a decision cannot supersede nothing", async () => {
  const { dir, hooks, call, j } = await harness()
  try {
    await call("design_start", { system: "order", brief: "b", slug: "order", mode: "fast" })
    // Calls made in parallel arrive in any order; with explicit ids the ledger still reads in order.
    await Promise.all(["R-003", "R-001", "R-002"].map((id) => call("design_add_requirement", { slug: "order", id, text: `text of ${id}`, priority: "must" })))
    expect((await readState(dir, "order")).requirements.items.map((r: any) => r.id)).toEqual(["R-001", "R-002", "R-003"])
    const ledger = await fs.readFile(path.join(dir, "docs", "design", "order", "01-requirements.md"), "utf8")
    expect(ledger.indexOf("R-001")).toBeLessThan(ledger.indexOf("R-002"))
    expect(ledger.indexOf("R-002")).toBeLessThan(ledger.indexOf("R-003"))
    expect(hooks.tools.design_add_requirement.description).toContain("in the order the calls arrive")

    await call("design_confirm_requirements", { slug: "order" })
    expect(j(await call("design_record_decision", { slug: "order", decision: "A" })).id).toBe("D-001")
    const nothing = j(await call("design_record_decision", { slug: "order", decision: "B", supersedes: "D-009" }))
    expect(nothing).toEqual({ ok: false, error: "supersedes 'D-009' names no recorded decision (D-001)." })
    expect((await readState(dir, "order")).decisions.length).toBe(1)
    expect(j(await call("design_record_decision", { slug: "order", decision: "B", supersedes: "D-001" })).ok).toBe(true)

    // A terminal run takes no requirement, and the refusal says how to reopen it.
    await call("design_stop", { slug: "order" })
    const closed = j(await call("design_add_requirement", { slug: "order", text: "late", priority: "must" }))
    expect(closed.error).toContain("this run is terminal (stopped)")
    expect(closed.error).toContain("design_resume reopens it")
    await call("design_resume", { slug: "order" })
    expect(j(await call("design_add_requirement", { slug: "order", text: "late", priority: "must" })).id).toBe("R-004")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a requirement added while a round is in flight is accepted and named to each agent at its next turn", async () => {
  const { dir, client, hooks, call, j } = await harness()
  try {
    // Mid-round: the Architect's next dispatch names it.
    await readyRun(call, "latea")
    await call("design_respond", { slug: "latea", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await call("design_begin_round", { slug: "latea" })
    const added = j(await call("design_add_requirement", { slug: "latea", text: "late must", priority: "must" }))
    expect(added).toMatchObject({ ok: true, id: "R-002" })
    expect(added.note).toContain("R-002 joined the ledger in round 1 (falsifying)")
    expect(added.note).toContain("cannot be accepted until a Falsifier round that began after it has passed")
    const st = await readState(dir, "latea")
    expect(st.requirements.version).toBe(2)
    expect(st.requirements.items[1].added).toMatchObject({ round: 1, version: 2 })
    // The seed, added before confirmation, carries no marker.
    expect(st.requirements.items[0].added).toBeUndefined()
    expect(await fs.readFile(path.join(dir, "docs", "design", "latea", "01-requirements.md"), "utf8")).toContain("| R-002 | must | late must (added v2, round 1) |")
    // The ledger is live: the round in flight may already cite it.
    const v = JSON.parse(findingsVerdict(1, ["F-001"]))
    v.findings[0].requirement_ids = ["R-002"]
    expect(j(await call("design_submit_verdict", { slug: "latea", verdict_json: JSON.stringify(v) })).ok).toBe(true)
    await call("design_dispatch", { slug: "latea" })
    const architect = promptText(client.prompts[client.prompts.length - 1])
    expect(architect).toContain("Role: architect")
    expect(architect).toContain("NEW IN THE LEDGER: R-002")
    expect(architect).toContain("This revision must meet it")

    // Between confirmation and the first round: the first Falsifier is told, and nothing is held.
    await readyRun(call, "lateb")
    await call("design_respond", { slug: "lateb", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    const early = j(await call("design_add_requirement", { slug: "lateb", text: "late must", priority: "must" }))
    expect(early.note).toContain("before the first round")
    await call("design_dispatch", { slug: "lateb" })
    const falsifier = promptText(client.prompts[client.prompts.length - 1])
    expect(falsifier).toContain("Role: falsifier")
    expect(falsifier).toContain("NEW IN THE LEDGER: no review has yet held the design to R-002, added to the ledger after it was confirmed")
    expect(falsifier).not.toContain("VERIFICATION PASS")
    // Before confirmation there is nothing to say: the ledger is still a draft.
    await call("design_start", { system: "latec", brief: "b", slug: "latec", mode: "fast" })
    expect(j(await call("design_add_requirement", { slug: "latec", text: "r", priority: "must" })).note).toBeUndefined()
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("an acceptance in the round a requirement arrived in waits for a review that has seen it", async () => {
  for (const short of [false, true]) {
    const { dir, client, hooks, call, j } = await harness()
    try {
      const slug = short ? "lshort" : "lmet"
      await readyRun(call, slug) // fast: 3 rounds, k 2
      await call("design_respond", { slug, response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
      // The run that falls short gets a first round with a finding, so that it is accepted at the budget.
      const rounds = short ? [1, 2, 3] : [1, 2]
      for (const r of rounds) {
        await call("design_begin_round", { slug })
        if (r === rounds.at(-1)) expect(j(await call("design_add_requirement", { slug, text: "late must", priority: "must" })).id).toBe("R-002")
        const first = short && r === 1
        await call("design_submit_verdict", { slug, verdict_json: first ? findingsVerdict(1, ["F-001"]) : cleanVerdict(r, fullCov) })
        await call("design_respond", { slug, response_json: JSON.stringify({ round: r, responses: first ? [{ finding_id: "F-001", disposition: "fix" }] : [] }) })
      }
      // Two clean rounds converge; with the late requirement the run goes on instead.
      let st = await readState(dir, slug)
      expect(st.phase).toBe("designing")
      expect(st.verify).toEqual({ target: "converged", ids: [], round: rounds.at(-1) })
      await call("design_dispatch", { slug })
      const last = promptText(client.prompts[client.prompts.length - 1])
      expect(last).toContain("VERIFICATION PASS: the run is ready to be accepted, but no review has yet held the design to R-002")
      expect(last).toContain(`after round ${rounds.at(-1)}'s review began`)
      const round = rounds.length + 1
      if (!short) {
        expect(j(await call("design_submit_verdict", { slug, verdict_json: cleanVerdict(round, fullCov) })).ok).toBe(true)
        expect((await readState(dir, slug)).phase).toBe("converged")
      } else {
        // The pass finds the design short of it, past the round budget.
        const v = JSON.parse(findingsVerdict(round, ["F-002"]))
        v.findings[0].requirement_ids = ["R-002"]
        expect(j(await call("design_submit_verdict", { slug, verdict_json: JSON.stringify(v) })).ok).toBe(true)
        st = await readState(dir, slug)
        expect(st.phase).toBe("budget_stopped")
        expect(st.stop_reason).toBe("late_requirement_open")
      }
    } finally {
      await hooks.dispose?.()
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

test("a decompose root reviews a late requirement before its hold opens", async () => {
  const { dir, hooks, call, client, j } = await harness()
  try {
    await call("design_start", { system: "ldec", brief: "b", slug: "ldec", mode: "fast", decompose: true, decomposition: "confirm" })
    await call("design_add_requirement", { slug: "ldec", text: "sys", priority: "must" })
    await call("design_confirm_requirements", { slug: "ldec" })
    await call("design_respond", { slug: "ldec", response_json: JSON.stringify({ round: 0, design_revision: "v1", responses: [] }) })
    await fs.writeFile(path.join(dir, "docs", "design", "ldec", "decomposition.json"), JSON.stringify(twoSubManifest("ldec")))
    await call("design_begin_round", { slug: "ldec" })
    expect(j(await call("design_add_requirement", { slug: "ldec", text: "late could", priority: "could" })).id).toBe("R-002")
    await call("design_submit_verdict", { slug: "ldec", verdict_json: cleanVerdict(1, fullCov) })
    await call("design_respond", { slug: "ldec", response_json: JSON.stringify({ round: 1, responses: [] }) })
    // The board is clean, but subsystems would be designed on a root nobody held to R-002.
    const s = await readState(dir, "ldec")
    expect(s.phase).toBe("designing")
    expect(s.verify).toEqual({ target: "awaiting_decomposition", ids: [], round: 1 })
    expect(s.subsystems.length).toBe(0)
    await call("design_dispatch", { slug: "ldec" })
    const last = promptText(client.prompts[client.prompts.length - 1])
    expect(last).toContain("VERIFICATION PASS: the run is ready to split into subsystems, but no review has yet held the design to R-002")
    expect(j(await call("design_submit_verdict", { slug: "ldec", verdict_json: cleanVerdict(2, fullCov) })).ok).toBe(true)
    expect((await readState(dir, "ldec")).phase).toBe("awaiting_decomposition")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("what the agents are given never sends them to the plugin's source", async () => {
  const { dir, hooks, call } = await harness()
  try {
    const protocol = String(await call("design_protocol", {}))
    // No file or function of the plugin is named: each used to read as a place to look a rule up.
    expect(protocol.match(/\b(?:core|server|tools|scheduler|guards)\.ts\b|pumpChildren|childrenGate/g)).toBeNull()
    expect(protocol).toContain("This is the whole contract")
    expect(protocol).toContain("## Constraints and assumptions")
    expect(protocol).toContain("The document defines an id by starting a line with it")
    expect(protocol).toContain("keeps a turn's last 20 commands")
    expect(protocol).toContain("`failure` covers `reliability` findings")
    for (const role of ["architect", "falsifier"]) expect(hooks.agents[role].system).toContain("Never read the plugin's source code")
    expect(hooks.agents.falsifier.system).toContain("constraints.ids")
    // Evidence is matched to a command the agent ran: the tool says how, and what it keeps.
    expect(hooks.tools.design_record_evidence.input.properties.command.description).toContain("omit it to record the command run last")
  } finally {
    await hooks.dispose?.()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
