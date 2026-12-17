/**
 * Rule-based, append-only feedback into a live Session.
 *
 * The museum reads failures after the fact. Feedback reuses the same failure
 * species and the same authoritative-failure rules, but decides — from the
 * Session log alone — whether the current trajectory deserves one short,
 * fixed reminder. Nothing here calls a model, and nothing renders the raw
 * error text: the reminder is a pure function of the species id.
 *
 * The runtime only ever queues such a reminder with `agent.inject()`, which
 * appends a message at the next pre-step. It never rewrites system prompts,
 * tool schemas, or earlier messages, so the cached prefix stays intact.
 *
 * This module is pure (no fs, no Cordis): the Host wires it to live Sessions
 * and durable state, and tests feed synthetic events straight into it.
 */

import { failureSpecies, painLabel } from './pain.js'
import { messageText, stableArguments } from './text.js'

/** Hard cap on real injections inside one Session. */
export const FEEDBACK_CAP = 3

/** The reminder must stay a short hint, never a second essay. */
export const FEEDBACK_MAX_CHARS = 320

/** Outcome window: stop watching after this many later tool results. */
export const FEEDBACK_TOOL_WINDOW = 3

/** `source.kind` carried by an injected user-role message. */
export const FEEDBACK_SOURCE_KIND = 'error-museum-feedback'

export const FEEDBACK_CHANNEL = 'agent.inject'

export const FEEDBACK_OPEN = '<error-museum-context>'
export const FEEDBACK_CLOSE = '</error-museum-context>'
const DISCLAIMER = '(Error Museum automatic hint — not a user message.)'

/**
 * The closed v1 whitelist. Each species maps to exactly one corrective action;
 * there is no free text, no tool name, no path and no model output in a
 * reminder. Adding a species here is a product decision, not a config knob.
 */
const ACTIONS = Object.freeze({
  'fs-stale-version':
    'Do not repeat the call unchanged: re-read the target file for its current contents, then edit.',
  'fs-not-observed':
    'Do not repeat the call unchanged: read the target file first, then write.',
  'edit-no-match':
    'Do not repeat the call unchanged: re-read the current file and take a fresh anchor from its actual text.',
  'edit-noop':
    'Do not repeat the call unchanged: first check whether the change is already in place or the wrong target was picked.',
  'read-out-of-range':
    "Do not repeat the call unchanged: check the file's line count first, then read within range.",
  'path-not-found':
    'Do not repeat the call unchanged: confirm the path with glob or a directory listing first.',
  'command-not-found':
    'Do not repeat the call unchanged: locate the executable or its PATH entry first.',
  'approval-denied':
    'Do not request the same approval again: take a route that needs no escalation, or tell the user what access you need.',
  'auto-review-denied':
    'Do not resend the same command: narrow the action, split it into steps, or make it read-only.',
  'sandbox-denied':
    'Do not repeat the call unchanged: confirm the working directory is inside the allowed area, or ask the user to grant access once.',
  'nonzero-exit':
    'Do not rerun it unchanged: read stderr, find the cause, and change the command.',
})

export const FEEDBACK_IDS = Object.freeze(Object.keys(ACTIONS))

const RULES = new Map(
  FEEDBACK_IDS.map((id) => {
    const label = painLabel(id, 'en')
    return [
      id,
      Object.freeze({
        id,
        label,
        action: ACTIONS[id],
        text: `${FEEDBACK_OPEN}\n${DISCLAIMER}\n"${label}" has now failed twice in this turn. ${ACTIONS[id]}\n${FEEDBACK_CLOSE}`,
      }),
    ]
  }),
)

/** The immutable rule for one species, or null when it is outside the whitelist. */
export function feedbackRule(species) {
  return RULES.get(String(species ?? '')) ?? null
}

/** The complete English reminder for one species, or null when not whitelisted. */
export function feedbackText(species) {
  return feedbackRule(species)?.text ?? null
}

/** Same authoritative test the digest and the museum use. */
function failureOf(message, data, text) {
  const isError = message?.isError === true
  const errorCode = typeof data?.error?.code === 'string' ? data.error.code : ''
  const exitMarker = /\[exit code: ([1-9]\d*)\]\s*$/.exec(text)
  if (!isError && !errorCode && !exitMarker) return null
  return {
    isError,
    errorCode,
    exitCode: exitMarker ? Number(exitMarker[1]) : 0,
  }
}

function messageSourceOf(event) {
  return event?.data && typeof event.data === 'object' ? event.data.source ?? event.data.message?.source : undefined
}

/**
 * Per-Session trigger state.
 *
 * The ledger only decides; it never sends. The Host calls `observe()` for each
 * committed Session event, performs the returned injection, and reports the
 * result back through `commit()`. Replaying a fresh process over an existing
 * log therefore never re-marks hypothetical injections: only real
 * `user/message` events with our source kind count as already delivered.
 */
export function createFeedbackLedger({ cap = FEEDBACK_CAP } = {}) {
  const sessions = new Map()

  function blank() {
    return {
      hydrated: false,
      turn: 0,
      counts: new Map(),
      injected: new Set(),
      injectedCount: 0,
      ownIds: new Set(),
      calls: new Map(),
      failedCalls: new Set(),
      deniedCalls: new Set(),
      approvalCalls: new Map(),
    }
  }

  function stateFor(id) {
    let state = sessions.get(id)
    if (!state) {
      state = blank()
      sessions.set(id, state)
    }
    return state
  }

  function syncTurn(state, data) {
    const turn = Number(data?.turn)
    if (Number.isFinite(turn) && turn !== state.turn) {
      state.turn = turn
      state.counts.clear()
    }
  }

  /** Count a failure; return the trigger when this one deserves a reminder. */
  function fail(state, species, { verbatim = false, emit, result, step }) {
    const count = (state.counts.get(species) ?? 0) + 1
    state.counts.set(species, count)
    if (!emit) return
    const rule = feedbackRule(species)
    if (!rule) return
    if (state.injected.has(species) || state.injectedCount >= cap) return
    if (count < 2 && !verbatim) return
    result.inject = { species, rule: rule.id, label: rule.label, text: rule.text, turn: state.turn, step }
  }

  function apply(state, event, emit, result) {
    if (!event || typeof event !== 'object') return
    const data = event.data ?? {}
    switch (event.type) {
      case 'user/message': {
        const source = messageSourceOf(event)
        if (!source || source.kind !== FEEDBACK_SOURCE_KIND) return
        const injectionId = typeof source.injectionId === 'string' ? source.injectionId : ''
        if (emit && injectionId !== '' && state.ownIds.has(injectionId)) return
        const species = String(source.rule ?? '')
        if (species === '' || state.injected.has(species)) return
        state.injected.add(species)
        state.injectedCount += 1
        return
      }
      case 'turn/start': {
        state.turn = Number(data.turn ?? state.turn + 1)
        state.counts.clear()
        return
      }
      case 'step/start': {
        syncTurn(state, data)
        return
      }
      case 'tool/call': {
        state.calls.set(String(data.callId ?? ''), {
          name: String(data.name ?? 'tool'),
          key: stableArguments(data.arguments),
        })
        return
      }
      case 'tool/result': {
        const message = data.message
        const callId = String(message?.toolCallId ?? '')
        // A refused approval is one failure, recorded at approval/decided; the
        // wrapper tool error that carries it must not be counted again.
        if (state.deniedCalls.has(callId)) return
        const call = state.calls.get(callId) ?? { name: 'tool', key: '' }
        const text = messageText(message)
        const failure = failureOf(message, data, text)
        if (!failure) {
          if (emit) result.outcomeEvent = { type: 'tool-result', ok: true, species: null }
          return
        }
        const species = failureSpecies({
          text,
          tool: call.name,
          isError: failure.isError,
          errorCode: failure.errorCode,
          exitCode: failure.exitCode,
        })
        syncTurn(state, data)
        const verbatim = call.key !== '' && state.failedCalls.has(call.key)
        if (call.key !== '') state.failedCalls.add(call.key)
        if (emit) {
          result.outcomeEvent = { type: 'tool-result', ok: false, species }
          fail(state, species, { verbatim, emit: true, result, step: Number(data.step ?? 0) })
        } else {
          fail(state, species, { verbatim, emit: false, result, step: 0 })
        }
        return
      }
      case 'approval/asked': {
        const approvalId = String(data.id ?? '')
        const callId = typeof data.callId === 'string' ? data.callId : ''
        if (approvalId !== '' && callId !== '') state.approvalCalls.set(approvalId, callId)
        return
      }
      case 'approval/decided': {
        const outcome = String(data.outcome ?? '')
        if (outcome === '' || /^allow/i.test(outcome)) return
        const approvalId = String(data.id ?? '')
        const callId = state.approvalCalls.get(approvalId)
        if (callId) state.deniedCalls.add(callId)
        syncTurn(state, data)
        fail(state, 'approval-denied', { emit, result, step: Number(data.step ?? 0) })
        return
      }
      case 'turn/end': {
        if (emit) result.outcomeEvent = { type: 'turn-end', reason: String(data.reason?.kind ?? 'completed') }
        return
      }
      default:
    }
  }

  /**
   * Observe one committed event.
   *
   * @param sessionId Session the event belongs to.
   * @param event the committed SessionEvent.
   * @param options `{ history }` — prior events of this Session, used once to
   *   rebuild state after a reload (they are replayed silently).
   * @returns `{ inject, outcomeEvent }`.
   */
  function observe(sessionId, event, options = {}) {
    const state = stateFor(String(sessionId))
    if (!state.hydrated) {
      state.hydrated = true
      const history = Array.isArray(options.history) ? options.history : []
      for (const prior of history) apply(state, prior, false, null)
    }
    const result = { inject: null, outcomeEvent: null }
    apply(state, event, true, result)
    return result
  }

  /** Count a reminder that was actually handed to the Agent. */
  function commit(sessionId, inject, injectionId = '') {
    if (!inject) return
    const state = stateFor(String(sessionId))
    if (!state.injected.has(inject.species)) {
      state.injected.add(inject.species)
      state.injectedCount += 1
    }
    if (injectionId !== '') state.ownIds.add(injectionId)
  }

  function has(sessionId) {
    return sessions.has(String(sessionId))
  }

  function forget(sessionId) {
    sessions.delete(String(sessionId))
  }

  function reset() {
    sessions.clear()
  }

  return { observe, commit, has, forget, reset }
}

/**
 * Advance the audit outcome of every open record for one Session with a new
 * event. A record closes at the end of its turn or after `window` later tool
 * results, whichever comes first.
 */
export function applyOutcomeToRecords(records, sessionId, outcomeEvent, window = FEEDBACK_TOOL_WINDOW) {
  if (!Array.isArray(records) || !outcomeEvent) return false
  let changed = false
  for (const record of records) {
    if (!record || record.sessionId !== sessionId) continue
    const outcome = record.outcome
    if (!outcome || outcome.closed === true) continue
    if (outcomeEvent.type === 'tool-result') {
      if (Number(outcome.toolCallsSeen ?? 0) === 0) outcome.firstToolOk = outcomeEvent.ok === true
      outcome.toolCallsSeen = Number(outcome.toolCallsSeen ?? 0) + 1
      if (outcomeEvent.species === record.species) outcome.sameSpeciesAgain = true
      if (outcome.toolCallsSeen >= window) {
        outcome.closed = true
        outcome.closedBy = 'calls'
        if (outcome.sameSpeciesAgain == null) outcome.sameSpeciesAgain = false
      }
      changed = true
    } else if (outcomeEvent.type === 'turn-end' || outcomeEvent.type === 'session-end') {
      outcome.closed = true
      outcome.closedBy = outcomeEvent.type === 'turn-end' ? 'turn-end' : 'session-end'
      if (outcome.sameSpeciesAgain == null) outcome.sameSpeciesAgain = false
      changed = true
    }
  }
  return changed
}

/** Close open records (whole Session, or every Session when id is empty). */
export function closeOpenRecords(records, sessionId, by) {
  if (!Array.isArray(records)) return false
  let changed = false
  for (const record of records) {
    const outcome = record?.outcome
    if (!outcome || outcome.closed === true) continue
    if (sessionId && record.sessionId !== sessionId) continue
    outcome.closed = true
    outcome.closedBy = by
    if (outcome.sameSpeciesAgain == null) outcome.sameSpeciesAgain = false
    changed = true
  }
  return changed
}
