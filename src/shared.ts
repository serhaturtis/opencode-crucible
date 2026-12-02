// Constants and predicates shared by the rules engine, the server and the TUI. Pure: no I/O and no
// host imports, so the TUI (which is shipped as source) loads it as it is, and nothing is duplicated.

// Severity of a finding that can hold convergence.
export const GATE_SEVERITIES = new Set(["blocker", "major"])

export const TERMINAL = new Set(["converged", "accepted_with_reservations", "budget_stopped", "no_progress", "stopped", "blocked"])
export const ACCEPTED_TERMINAL = new Set(["converged", "accepted_with_reservations"])

export function isAcceptedTerminal(phase: string) {
  return ACCEPTED_TERMINAL.has(phase)
}

export function isCited(finding: any) {
  const constraint = typeof finding?.constraint_ref === "string" ? finding.constraint_ref.trim() : ""
  return (Array.isArray(finding?.requirement_ids) && finding.requirement_ids.length > 0) || constraint.length > 0
}

// A finding that holds the gate: validated binding evidence, or contested pending adjudication.
// A weak "needs_adjudication" request is escalated/held but intentionally does not gate.
export function isGating(f: any) {
  if (!GATE_SEVERITIES.has(f?.severity)) return false
  return f.status === "binding" || (f.status === "needs_adjudication" && f.contested === true)
}

// A finding settled by a disposition or a ruling: it neither gates nor counts as open.
export const SETTLED = new Set(["resolved", "accepted_risk"])
export function isSettled(f: any) {
  return SETTLED.has(f?.status)
}

// An escalation that still awaits the user.
export const PENDING_ESCALATION = "pending_user_ratification"
export function isPendingEscalation(e: any) {
  return e?.status === PENDING_ESCALATION
}

// Every escalation of a run: the `escalations` set, or the older single `escalation` mirror.
export function allEscalations(state: any): any[] {
  const list = state?.escalations
  if (Array.isArray(list) && list.length) return list
  return state?.escalation ? [state.escalation] : []
}

// Escalations that still await the user.
export function pendingEscalationsOf(state: any): any[] {
  return allEscalations(state).filter(isPendingEscalation)
}
