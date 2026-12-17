/**
 * Host wiring for live feedback.
 *
 * `session/event` is a post-commit, read-only feed. This module listens to it,
 * asks the pure ledger whether the just-committed failure deserves a reminder,
 * and — only then — hands one frozen user-role message to `agent.inject()` on
 * the Agent that owns the Session. The call is append-only: the Agent queues
 * the message for the next pre-step, and nothing already in the prompt (system
 * prompt, tool schemas, model choice, earlier messages) is touched, so the
 * provider's cached prefix stays valid.
 *
 * Every failure path is swallowed: a broken store or a missing service must
 * never break the Agent loop that was only passing by.
 */

import { randomUUID } from 'node:crypto'

import {
  FEEDBACK_CHANNEL,
  FEEDBACK_SOURCE_KIND,
  createFeedbackLedger,
  feedbackRule,
} from '../feedback.js'

/** Only top-level interactive Sessions: never subagent / workflow children. */
export function isTopLevelSession(session) {
  const header = session?.header ?? {}
  if (header.parentSession) return false
  if (header.origin === 'subagent') return false
  if (Number(header.delegationDepth ?? 0) > 0) return false
  return true
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/**
 * One injection message. `source.kind` is this plugin's own kind, so the
 * museum can tell its own hints apart from real user messages and any digest
 * counts it as injected context rather than a new user request.
 */
export function createInjectedMessage({ text, species, injectionId }) {
  return deepFreeze({
    id: typeof randomUUID === 'function' ? randomUUID() : `${Date.now()}-${Math.random()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: FEEDBACK_SOURCE_KIND,
      rule: species,
      injectionId,
      channel: FEEDBACK_CHANNEL,
    },
  })
}

export function createFeedback(access, settings, store, options = {}) {
  const ledger = createFeedbackLedger({ cap: settings.feedbackCap })
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const makeId = typeof options.makeId === 'function' ? options.makeId : () => randomUUID()
  const injectInto = typeof options.injectInto === 'function'
    ? options.injectInto
    : (sessionId, message) => {
        const agents = access.get('agents')
        const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
        if (!agent || typeof agent.inject !== 'function') return false
        agent.inject(message)
        return true
      }

  const defaultEnabled = () => settings.feedback === true
  const isEnabled = () => store.enabled(defaultEnabled())

  function observe(session, event) {
    try {
      if (!isEnabled()) return
      if (!session || typeof session !== 'object') return
      const sessionId = String(session.id ?? '')
      if (sessionId === '' || !isTopLevelSession(session)) return

      let history
      if (!ledger.has(sessionId) && typeof session.ownEvents === 'function') {
        try {
          const events = session.ownEvents()
          if (Array.isArray(events)) {
            history = events.filter((item) => item !== event && !(item && event && item.seq === event.seq))
          }
        } catch {
          history = undefined
        }
      }

      const decision = ledger.observe(sessionId, event, { history })
      if (decision.outcomeEvent) store.applyOutcome(sessionId, decision.outcomeEvent)
      if (!decision.inject) return

      const rule = feedbackRule(decision.inject.species)
      if (!rule) return
      const recordId = makeId()
      const record = {
        id: recordId,
        at: now(),
        sessionId,
        species: rule.id,
        speciesLabel: rule.label,
        rule: rule.id,
        language: 'en',
        channel: FEEDBACK_CHANNEL,
        text: rule.text,
        turn: Number(decision.inject.turn) || 0,
        step: Number(decision.inject.step) || 0,
        outcome: { firstToolOk: null, sameSpeciesAgain: null, toolCallsSeen: 0, closed: false, closedBy: null },
      }
      const message = createInjectedMessage({ text: rule.text, species: rule.id, injectionId: recordId })
      if (!injectInto(sessionId, message)) return
      ledger.commit(sessionId, decision.inject, recordId)
      store.add(record)
    } catch {
      /* a museum hint is never allowed to break the Session that triggered it */
    }
  }

  function forget(sessionId) {
    try {
      const id = String(sessionId ?? '')
      ledger.forget(id)
      store.closeOpen(id, 'session-end')
    } catch {
      /* ignored on purpose */
    }
  }

  return {
    observe,
    forget,
    isEnabled,
    defaultEnabled,
    cap: settings.feedbackCap,
    setEnabled(value) {
      const next = value === true
      store.setEnabled(next)
      if (!next) store.closeOpen('', 'disabled')
      return next
    },
    records() {
      return store.records()
    },
    dispose() {
      try {
        store.closeOpen('', 'disposed')
        ledger.reset()
      } catch {
        /* ignored */
      }
    },
    flush() {
      return store.flush()
    },
  }
}
