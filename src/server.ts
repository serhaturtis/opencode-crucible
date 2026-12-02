// The Crucible opencode plugin: registration (agents, command, tools, hooks) and the bus event loop.

import type { Plugin } from "@opencode/plugin"
import * as path from "node:path"
import { z } from "zod"
import { enqueueEvent } from "./events.ts"
import { relDesignDir } from "./paths.ts"
import { captureShellRun, recordRefusal } from "./server/evidence"
import { onPermissionAsked, onPermissionEvaluate, onPermissionReplied, rewriteShellCommand } from "./server/guards"
import { ARCHITECT_PROMPT, COMMAND_TEMPLATE, FALSIFIER_PROMPT, REFEREE_PROMPT } from "./server/prompts"
import { compactionContext, ensureRefereeAgent } from "./server/reporting"
import { killMarked, noteTool, onBusy, onIdle, onSessionDeleted, onSessionError, onSessionInterrupted, parseModelRef, recoverRuns, stopWatchdogSweeper, touchWatchdog } from "./server/scheduler"
import { COMPACTION_EVENTS, CONTEXTS, OPTIONS, WATCHDOG_ACTIVITY_EVENTS, lastCompacted, options, pauseWatchdog, recoveredDirs, watchdogs } from "./server/state"
import { TOOL_DEFINITIONS } from "./server/tools"

// The session an event belongs to (V2 payloads carry `data.sessionID`).
function eventSessionID(event: any): string | null {
  return event?.data?.sessionID || event?.properties?.sessionID || null
}

// Inject (or refresh) an agent through the V2 agent editor: the plugin owns the agent's
// system prompt and mode; a user's own configuration keeps the rest.
function injectAgent(editor: any, id: string, defaults: { name: string; description: string; model?: any; system: string }) {
  const existing = editor.get(id)
  editor.update(id, (agent: any) => {
    if (!existing) agent.name = defaults.name
    agent.mode = "subagent"
    agent.system = defaults.system
    if (!agent.description) agent.description = defaults.description
    if (defaults.model && !agent.model) agent.model = defaults.model
  })
}

// The bus-event work a Crucible run reacts to, as a deferred job (or null).
function eventJob(dir: string, event: any): (() => Promise<void>) | null {
  const sid = eventSessionID(event)
  const statusType = event?.data?.status?.type
  if (event?.type === "session.deleted") {
    const id = event?.data?.sessionID
    return id ? () => onSessionDeleted(dir, id) : null
  }
  if (!sid) return null
  if (event.type === "session.status" && statusType === "busy") return () => onBusy(dir, sid)
  if (event.type === "session.idle" || event.type === "session.execution.succeeded" || (event.type === "session.status" && statusType === "idle")) {
    return () => onIdle(dir, sid, Number(event?.created) || undefined)
  }
  if (event.type === "session.execution.failed") return () => onSessionError(dir, sid, event?.data?.error, Number(event?.created) || undefined)
  // Every bus event carries its creation time (the host's schema requires it); it tells a late report
  // from the turn in flight, whichever handler reads it.
  if (event.type === "session.execution.interrupted") return () => onSessionInterrupted(dir, sid, String(event?.data?.reason || ""), Number(event?.created) || undefined)
  return null
}

// The work one received bus event triggers (watchdog liveness, tool tracking, runs).
async function handleBusEvent(dir: string, event: any) {
  const sid = eventSessionID(event)
  // Track the tool set first: the heartbeat persists the window that set implies.
  if (sid && (event.type === "session.tool.input.started" || event.type === "session.tool.called" || event.type === "session.tool.success" || event.type === "session.tool.failed")) {
    noteTool(sid, event)
  }
  // Real work from a dispatched child resets its inactivity window.
  if (sid && WATCHDOG_ACTIVITY_EVENTS.has(event.type)) touchWatchdog(sid)
  // A prompt pauses the watchdog from the moment it arrives, not from when the queued job has read
  // the run's state: on a slow disk that read can outlast a short inactivity window, and the turn
  // a user is being asked about would be aborted meanwhile. The job decides what happens next: an
  // unattended run rejects the prompt and resumes the watchdog itself; an interactive one waits.
  if (event.type === "permission.asked") {
    if (sid) pauseWatchdog(sid, event.data?.id)
    enqueueEvent(() => onPermissionAsked(dir, event.data))
  } else if (sid && event.type === "permission.replied") enqueueEvent(() => onPermissionReplied(sid, event.data?.requestID))
  // A compaction can end a turn's step with an idle; remember it so that idle is not read as the turn ending.
  if (sid && COMPACTION_EVENTS.has(event.type)) lastCompacted.set(sid, Date.now())
  const job = eventJob(dir, event)
  if (!job) return
  // Handle events off the bus in arrival order to avoid deadlock.
  enqueueEvent(job)
}

export default {
  id: "opencode-crucible",
  async setup(ctx: Plugin.Context) {
    const directory = path.resolve(ctx.location?.directory || process.cwd())
    CONTEXTS.set(directory, ctx)
    const pluginOptions = ctx.options || {}
    OPTIONS.set(directory, pluginOptions)
    let disposed = false

    // Inject (or refresh) the Architect and Falsifier agents; a user's own agent config wins where set.
    const roleModel = (ref: any) => {
      const model = parseModelRef(ref)
      return model ? { providerID: model.providerID, id: model.modelID } : undefined
    }
    await ctx.agent.transform((editor: any) => {
      injectAgent(editor, "architect", {
        name: "Architect",
        description: "Crucible Architect: generates and revises the system design and its documentation.",
        model: roleModel(options(directory).architectModel),
        system: ARCHITECT_PROMPT,
      })
      injectAgent(editor, "falsifier", {
        name: "Falsifier",
        description: "Crucible Falsifier: adversarially attacks a design and reports evidence-backed findings.",
        model: roleModel(options(directory).falsifierModel),
        system: FALSIFIER_PROMPT,
      })
    })

    // The Referee command forwards the prompt under the built-in build agent.
    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "crucible",
        description: "Start a Crucible adversarial design run for a system.",
        execute: async ({ sessionID, prompt, delivery }: any) => {
          await ensureRefereeAgent(ctx, sessionID)
          await ctx.session.prompt({
            sessionID,
            text: `${REFEREE_PROMPT}\n\n${COMMAND_TEMPLATE.split("$ARGUMENTS").join(String(prompt?.text || "").trim())}`,
            delivery,
          })
        },
      })
    })

    // Direct tools (not code-mode): the agents call design_* by name.
    await ctx.tool.transform((editor: any) => {
      for (const [name, def] of Object.entries(TOOL_DEFINITIONS)) {
        editor.add({
          name,
          description: def.description,
          input: z.toJSONSchema(z.object(def.args), { target: "draft-2020-12" }),
          options: { codemode: false },
          execute: async (input: any, toolCtx: any) => {
            let result: string
            try {
              result = String(await def.execute(input, { ...toolCtx, directory }))
            } catch (error: any) {
              // An illegal transition or a missing run surfaces as an error; it is a refusal too.
              await recordRefusal(directory, name, input, toolCtx?.sessionID, { error: error?.message ?? String(error) })
              throw error
            }
            // A refusal comes back to the agent as an ordinary result (ok: false); it is logged as well.
            if (/"ok"\s*:\s*false/.test(result)) {
              let parsed: any
              try {
                parsed = JSON.parse(result)
              } catch {
                // not a JSON result (the protocol text)
              }
              if (parsed?.ok === false) await recordRefusal(directory, name, input, toolCtx?.sessionID, { error: parsed.error, problems: parsed.problems })
            }
            return { content: result }
          },
        })
      }
    })

    // A dispatched agent's shell command is labelled and marked before it runs, and its real output
    // and exit status are captured afterwards, so executable evidence is what the agent actually ran.
    await ctx.tool.hook("execute.before", async (event: any) => {
      try {
        await rewriteShellCommand(directory, event)
      } catch {
        // never throw from a hook
      }
    })
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        await captureShellRun(directory, event)
      } catch {
        // never throw from a hook
      }
    })

    // The V1 tool.execute.before guards, as V2 permission decisions.
    await ctx.permission.hook("evaluate", async (event: any) => {
      try {
        await onPermissionEvaluate(directory, event)
      } catch {
      }
    })

    // Keep the run state visible across compaction (V1's experimental.session.compacting).
    await ctx.session.hook("compaction", async (event: any) => {
      try {
        await compactionContext(directory, event)
      } catch {
        // never throw from a hook
      }
    })

    // The public V2 event stream carries every location's events; handle only this worktree's.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event?.location && directory && event.location.directory !== directory) continue
          try {
            await handleBusEvent(directory, event)
          } catch {
            // never let an event handler reject into the stream
          }
        }
      } catch {
      }
    })()

    // Recover stale runs once the agents, command, and tools are registered.
    if (!recoveredDirs.has(directory)) {
      recoveredDirs.add(directory)
      setTimeout(
        () => {
          if (!disposed) void recoverRuns(directory).catch(() => {})
        },
        Number(options(directory).recoverDelayMs) > 0 ? Number(options(directory).recoverDelayMs) : 2000,
      )
    }

    return async () => {
      disposed = true
      controller.abort()
      await killMarked(`CRUCIBLE_WORKTREE=${directory}`)
      // A re-created instance for this worktree recovers its runs again.
      recoveredDirs.delete(directory)
      if (CONTEXTS.get(directory) === ctx) CONTEXTS.delete(directory)
      // Only this instance's: a newer instance for the same worktree keeps its own.
      if (OPTIONS.get(directory) === pluginOptions) OPTIONS.delete(directory)
      // Only this instance's watchdogs: other instances in the process keep theirs.
      for (const [id, w] of [...watchdogs]) if (path.resolve(w.dir) === directory) watchdogs.delete(id)
      if (watchdogs.size === 0) stopWatchdogSweeper()
    }
  },
}
