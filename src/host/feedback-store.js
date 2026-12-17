/**
 * Durable state for live feedback: the runtime switch and the injection record.
 *
 * Everything lives in one small file next to the digests and audits,
 * `$DSH_HOME/dsh-error-museum/feedback.json`. The file is read synchronously
 * once at activation so a fire-and-forget `session/event` listener can decide
 * without awaiting disk. Writes are serialized and atomic (temp + rename); a
 * failed write only loses the audit copy, never the running Session.
 *
 * `enabled: null` means "no runtime choice yet"; the Config default applies.
 * `true` / `false` are explicit choices made in the museum panel.
 */

import { readFileSync, promises as fs } from 'node:fs'
import { join } from 'node:path'

import { ensureStateDir, stateDir } from './state-dir.js'
import {
  FEEDBACK_CHANNEL,
  FEEDBACK_TOOL_WINDOW,
  applyOutcomeToRecords,
  closeOpenRecords,
} from '../feedback.js'

const FILE_NAME = 'feedback.json'
const MAX_RECORDS = 200
const DAY_MS = 86_400_000

function boolOrNull(value) {
  return value === true ? true : value === false ? false : null
}

function normalizeOutcome(value) {
  const outcome = value && typeof value === 'object' ? value : {}
  return {
    firstToolOk: boolOrNull(outcome.firstToolOk),
    sameSpeciesAgain: boolOrNull(outcome.sameSpeciesAgain),
    toolCallsSeen: Math.max(0, Number(outcome.toolCallsSeen) || 0),
    closed: outcome.closed === true,
    closedBy: typeof outcome.closedBy === 'string' ? outcome.closedBy : null,
  }
}

function normalizeRecord(value) {
  if (!value || typeof value !== 'object') return null
  const id = typeof value.id === 'string' ? value.id : ''
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId : ''
  if (id === '' || sessionId === '') return null
  return {
    id,
    at: Number(value.at) || 0,
    sessionId,
    species: typeof value.species === 'string' ? value.species : '',
    speciesLabel: typeof value.speciesLabel === 'string' ? value.speciesLabel : '',
    rule: typeof value.rule === 'string' ? value.rule : typeof value.species === 'string' ? value.species : '',
    language: 'en',
    channel: typeof value.channel === 'string' ? value.channel : FEEDBACK_CHANNEL,
    text: typeof value.text === 'string' ? value.text : '',
    turn: Number(value.turn) || 0,
    step: Number(value.step) || 0,
    outcome: normalizeOutcome(value.outcome),
  }
}

function cloneRecord(record) {
  return { ...record, outcome: { ...record.outcome } }
}

export function createFeedbackStore({ days = 30, now = () => Date.now(), maxRecords = MAX_RECORDS } = {}) {
  let state = null
  let chain = Promise.resolve()

  function prune() {
    const from = now() - Math.max(1, Number(days) || 30) * DAY_MS
    state.records = state.records.filter((record) => record.at >= from)
    state.records.sort((a, b) => a.at - b.at)
    if (state.records.length > maxRecords) state.records = state.records.slice(-maxRecords)
  }

  function loaded() {
    if (state) return state
    state = { version: 1, enabled: null, records: [] }
    try {
      const parsed = JSON.parse(readFileSync(join(stateDir(), FILE_NAME), 'utf8'))
      if (parsed && typeof parsed === 'object') {
        state.enabled = boolOrNull(parsed.enabled)
        if (Array.isArray(parsed.records)) {
          state.records = parsed.records.map(normalizeRecord).filter(Boolean)
        }
      }
    } catch {
      /* no file yet, or unreadable: start with no runtime choice and no records */
    }
    prune()
    return state
  }

  function save() {
    chain = chain
      .then(async () => {
        prune()
        await ensureStateDir()
        const file = join(stateDir(), FILE_NAME)
        const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
        await fs.writeFile(temporary, JSON.stringify({ version: 1, enabled: state.enabled, records: state.records }), 'utf8')
        await fs.rename(temporary, file)
      })
      .catch(() => {
        /* persistence is best-effort; never throw into an Agent lifecycle */
      })
    return chain
  }

  return {
    path() {
      return join(stateDir(), FILE_NAME)
    },

    /** Effective switch: an explicit runtime choice wins over the Config default. */
    enabled(defaultValue) {
      const current = loaded()
      if (current.enabled === true) return true
      if (current.enabled === false) return false
      return defaultValue === true
    },

    setEnabled(value) {
      const current = loaded()
      current.enabled = value === true
      save()
    },

    add(record) {
      const current = loaded()
      const normalized = normalizeRecord(record)
      if (!normalized) return null
      current.records.push(normalized)
      save()
      return cloneRecord(normalized)
    },

    applyOutcome(sessionId, outcomeEvent) {
      const current = loaded()
      const changed = applyOutcomeToRecords(current.records, String(sessionId), outcomeEvent, FEEDBACK_TOOL_WINDOW)
      if (changed) save()
    },

    closeOpen(sessionId, by) {
      const current = loaded()
      const changed = closeOpenRecords(current.records, sessionId ? String(sessionId) : '', by)
      if (changed) save()
    },

    /** Newest first, detached copies for the HTTP layer. */
    records() {
      const current = loaded()
      return current.records.slice().sort((a, b) => b.at - a.at).map(cloneRecord)
    },

    flush() {
      return chain
    },
  }
}
