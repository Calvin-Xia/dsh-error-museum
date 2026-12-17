import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FEEDBACK_CAP,
  FEEDBACK_IDS,
  FEEDBACK_MAX_CHARS,
  FEEDBACK_OPEN,
  FEEDBACK_SOURCE_KIND,
  applyOutcomeToRecords,
  createFeedbackLedger,
  feedbackRule,
  feedbackText,
} from '../src/feedback.js'
import { createFeedback } from '../src/host/feedback.js'
import { createFeedbackStore } from '../src/host/feedback-store.js'
import { normalizeConfig } from '../src/host/services.js'

const EDIT_NO_MATCH = 'Error: String to replace not found in file'
const PATH_NOT_FOUND = 'Error: ENOENT: no such file or directory'
const READ_OUT_OF_RANGE = 'Error: offset 400 is out of range'
const EDIT_NOOP = 'Error: old_string and new_string must differ'

function turnStart(turn) {
  return { type: 'turn/start', data: { turn } }
}
function turnEnd(turn, kind = 'completed') {
  return { type: 'turn/end', data: { turn, reason: { kind } } }
}
function call(id, name, args, turn = 1, step = 1) {
  return { type: 'tool/call', data: { callId: id, name, arguments: JSON.stringify(args), turn, step } }
}
function result(id, text, { isError = true, turn = 1, step = 1 } = {}) {
  return {
    type: 'tool/result',
    data: {
      turn,
      step,
      message: { role: 'tool', toolCallId: id, isError, content: [{ type: 'text', text }] },
    },
  }
}

/** one authoritative failure of a species in a fresh call pair. */
function* failure(species, n, turn = 1) {
  const texts = {
    'edit-no-match': EDIT_NO_MATCH,
    'path-not-found': PATH_NOT_FOUND,
    'read-out-of-range': READ_OUT_OF_RANGE,
    'edit-noop': EDIT_NOOP,
    timeout: 'Error: command timed out',
  }
  const names = {
    'edit-no-match': 'edit',
    'path-not-found': 'read',
    'read-out-of-range': 'read',
    'edit-noop': 'edit',
    timeout: 'pwsh',
  }
  const id = `call-${species}-${n}`
  yield call(id, names[species] ?? 'edit', { n }, turn, n)
  yield result(id, texts[species] ?? 'Error: unknown', { turn, step: n })
}

function feed(ledger, sessionId, events) {
  const out = []
  for (const event of events) out.push(ledger.observe(sessionId, event))
  return out
}

test('the v1 whitelist is closed to exactly the eleven agreed species', () => {
  assert.equal(FEEDBACK_IDS.length, 11)
  assert.deepEqual(
    [...FEEDBACK_IDS].sort(),
    [
      'approval-denied',
      'auto-review-denied',
      'command-not-found',
      'edit-no-match',
      'edit-noop',
      'fs-not-observed',
      'fs-stale-version',
      'nonzero-exit',
      'path-not-found',
      'read-out-of-range',
      'sandbox-denied',
    ].sort(),
  )
  for (const excluded of ['tool-error', 'code:X', 'timeout', 'transport-error', 'auto-review-failed', 'shell-start-failed', 'turn-error', 'turn-max-tokens', 'user-retry', 'user-correction']) {
    assert.equal(feedbackRule(excluded), null, excluded)
    assert.equal(feedbackText(excluded), null, excluded)
  }
})

test('every reminder is fixed English, under 320 characters, and carries no raw error text', () => {
  for (const id of FEEDBACK_IDS) {
    const rule = feedbackRule(id)
    assert.ok(rule.text.startsWith(`${FEEDBACK_OPEN}\n`), id)
    assert.ok(rule.text.endsWith('</error-museum-context>'), id)
    assert.ok(rule.text.length <= FEEDBACK_MAX_CHARS, `${id}: ${rule.text.length}`)
    assert.ok(rule.text.includes('(Error Museum automatic hint — not a user message.)'), id)
    assert.ok(rule.text.includes(`"${rule.label}" has now failed twice in this turn.`), id)
    assert.ok(rule.text.includes(rule.action), id)
    // The only variable parts are the label and the action; the text never
    // embeds a tool result, a path, or a model sentence.
    assert.equal(feedbackText(id), rule.text)
  }
})

test('first failure is silent; the second failure of the same species in the same turn triggers once', () => {
  const ledger = createFeedbackLedger()
  const events = [...failure('edit-no-match', 1), ...failure('edit-no-match', 2), ...failure('edit-no-match', 3)]
  const results = []
  for (const event of events) {
    const step = ledger.observe('s1', event)
    results.push(step)
    // The Host commits only after agent.inject() accepted the message.
    if (step.inject) ledger.commit('s1', step.inject, `rec-${results.length}`)
  }
  const injected = results.filter((item) => item.inject)
  assert.equal(injected.length, 1)
  assert.equal(injected[0].inject.species, 'edit-no-match')
  assert.equal(injected[0].inject.text, feedbackText('edit-no-match'))
  assert.equal(injected[0].outcomeEvent.type, 'tool-result')
  assert.equal(injected[0].outcomeEvent.ok, false)
})

test('a new turn resets the per-turn count unless the identical failed call is retried verbatim', () => {
  const ledger = createFeedbackLedger()
  const silent = feed(ledger, 's1', [turnStart(1), ...failure('path-not-found', 1, 1), turnStart(2), ...failure('path-not-found', 2, 2)])
  assert.equal(silent.filter((item) => item.inject).length, 0)

  // Verbatim retry: same tool and same normalized arguments as a failed call.
  const args = { file_path: 'C:/x.txt', offset: 10 }
  const again = createFeedbackLedger()
  const out = feed(again, 's2', [
    turnStart(1),
    call('a1', 'read', args, 1, 1),
    result('a1', PATH_NOT_FOUND, { turn: 1, step: 1 }),
    turnStart(2),
    call('a2', 'read', { offset: 10, file_path: 'C:/x.txt' }, 2, 1),
    result('a2', PATH_NOT_FOUND, { turn: 2, step: 1 }),
  ])
  assert.equal(out.filter((item) => item.inject).length, 1)
  assert.equal(out.find((item) => item.inject).inject.species, 'path-not-found')
})

test('a different call with the same species in a new turn is not a verbatim retry', () => {
  const ledger = createFeedbackLedger()
  const out = feed(ledger, 's1', [
    turnStart(1),
    call('a1', 'read', { file_path: 'C:/x.txt', offset: 10 }, 1, 1),
    result('a1', PATH_NOT_FOUND, { turn: 1, step: 1 }),
    turnStart(2),
    call('a2', 'read', { file_path: 'C:/y.txt', offset: 20 }, 2, 1),
    result('a2', PATH_NOT_FOUND, { turn: 2, step: 1 }),
  ])
  assert.equal(out.filter((item) => item.inject).length, 0)
})

test('after a committed injection the species is never injected again in that Session', () => {
  const ledger = createFeedbackLedger()
  const first = feed(ledger, 's1', [...failure('edit-no-match', 1), ...failure('edit-no-match', 2)])
  const decision = first.find((item) => item.inject).inject
  ledger.commit('s1', decision, 'record-1')
  const later = feed(ledger, 's1', [...failure('edit-no-match', 3), ...failure('edit-no-match', 4), ...failure('edit-no-match', 5)])
  assert.equal(later.filter((item) => item.inject).length, 0)
})

test('the live ledger still sees the real injected message after a reload, without double counting it', () => {
  const history = []
  const original = createFeedbackLedger()
  history.push(turnStart(1))
  for (const event of failure('edit-no-match', 1)) {
    history.push(event)
    original.observe('s1', event)
  }
  history.push(turnStart(2))
  for (const event of failure('edit-no-match', 2, 2)) {
    history.push(event)
    original.observe('s1', event)
  }
  const decision = feedbackRule('edit-no-match')
  original.commit('s1', { species: 'edit-no-match' }, 'record-1')
  history.push({
    type: 'user/message',
    data: { role: 'user', source: { kind: FEEDBACK_SOURCE_KIND, rule: 'edit-no-match', injectionId: 'record-1' }, content: [{ type: 'text', text: decision.text }] },
  })

  // A fresh process replays the log: the delivered message counts as injected.
  const reloaded = createFeedbackLedger()
  const bridge = { type: 'step/start', data: { turn: 2, step: 9 } }
  reloaded.observe('s1', bridge, { history })
  const later = feed(reloaded, 's1', [...failure('edit-no-match', 3, 2), ...failure('edit-no-match', 4, 2)])
  assert.equal(later.filter((item) => item.inject).length, 0)
})

test('hypothetical triggers during a silent replay do not count as delivered injections', () => {
  const history = [turnStart(1), ...failure('edit-no-match', 1), ...failure('edit-no-match', 2)]
  // Nothing was actually injected in this history: no message with our source.
  const ledger = createFeedbackLedger()
  const out = feed(ledger, 's1', [...failure('edit-no-match', 3), ...failure('edit-no-match', 4)])
  // Without hydration the normal live path triggers; replay only happens with
  // the history option, as below.
  assert.equal(out.filter((item) => item.inject).length, 1)

  const reloaded = createFeedbackLedger()
  const next = reloaded.observe('s1', turnStart(2), { history })
  assert.equal(next.inject, null)
  const third = feed(reloaded, 's1', [...failure('edit-no-match', 5, 2), ...failure('edit-no-match', 6, 2)])
  assert.equal(third.filter((item) => item.inject).length, 1)
})

test('the Session cap defaults to three injections even across different species', () => {
  assert.equal(FEEDBACK_CAP, 3)
  const ledger = createFeedbackLedger()
  const session = 'cap-session'
  let created = 0
  for (const species of ['edit-no-match', 'path-not-found', 'read-out-of-range', 'edit-noop']) {
    const events = [...failure(species, 1), ...failure(species, 2)]
    for (const event of events) {
      const step = ledger.observe(session, event)
      if (step.inject) {
        created += 1
        ledger.commit(session, step.inject, `r-${created}`)
      }
      // Deliver the message event exactly as the Agent would.
      if (step.inject) {
        ledger.observe(session, {
          type: 'user/message',
          data: { role: 'user', source: { kind: FEEDBACK_SOURCE_KIND, rule: step.inject.species, injectionId: `r-${created}` } },
        })
      }
    }
  }
  assert.equal(created, 3)
})

test('failures outside the whitelist and successful output never trigger', () => {
  const ledger = createFeedbackLedger()
  const timeout = [...failure('timeout', 1), ...failure('timeout', 2), ...failure('timeout', 3)]
  assert.equal(feed(ledger, 's1', timeout).filter((item) => item.inject).length, 0)

  const other = createFeedbackLedger()
  const out = feed(other, 's2', [
    turnStart(1),
    call('ok1', 'read', { n: 1 }, 1, 1),
    result('ok1', 'Error: this is only successful stdout mentioning timeout', { isError: false, turn: 1, step: 1 }),
    call('ok2', 'read', { n: 1 }, 1, 2),
    result('ok2', 'Error: this is only successful stdout mentioning timeout', { isError: false, turn: 1, step: 2 }),
  ])
  assert.equal(out.filter((item) => item.inject).length, 0)
})

test('a refused approval is one failure at approval/decided; its wrapper tool error is not counted again', () => {
  const ledger = createFeedbackLedger()
  const events = []
  for (const n of [1, 2]) {
    events.push({ type: 'approval/asked', data: { id: `ap${n}`, callId: `apcall${n}`, toolName: 'pwsh', turn: 1, step: n } })
    events.push(call(`apcall${n}`, 'pwsh', { command: `x${n}` }, 1, n))
    events.push({ type: 'approval/decided', data: { id: `ap${n}`, outcome: 'denied', turn: 1, step: n } })
    events.push(result(`apcall${n}`, '[code] access_denied the user rejected tool', { turn: 1, step: n }))
  }
  const out = feed(ledger, 's1', events)
  const injected = out.filter((item) => item.inject)
  assert.equal(injected.length, 1)
  assert.equal(injected[0].inject.species, 'approval-denied')
  // The wrapper result never masquerades as a later tool outcome.
  assert.equal(out.filter((item) => item.outcomeEvent?.type === 'tool-result').length, 0)
  // Two approvals only: the wrappers did not push the count to four.
  assert.equal(ledger.observe('s1', result('apcall9', '[code] access_denied', { turn: 1, step: 9 })).inject, null)
})

test('outcomes: first later tool result, a repeat of the same species, then close after three calls', () => {
  const record = makeRecord('approval-denied')
  const records = [record]
  assert.equal(applyOutcomeToRecords(records, 's1', { type: 'tool-result', ok: true, species: null }), true)
  assert.equal(record.outcome.firstToolOk, true)
  assert.equal(record.outcome.toolCallsSeen, 1)
  assert.equal(record.outcome.sameSpeciesAgain, null)
  applyOutcomeToRecords(records, 's1', { type: 'tool-result', ok: false, species: 'approval-denied' })
  assert.equal(record.outcome.sameSpeciesAgain, true)
  assert.equal(record.outcome.closed, false)
  applyOutcomeToRecords(records, 's1', { type: 'tool-result', ok: true, species: null })
  assert.equal(record.outcome.closed, true)
  assert.equal(record.outcome.closedBy, 'calls')
  assert.equal(record.outcome.toolCallsSeen, 3)
})

test('outcomes close at turn end and ignore records from other Sessions', () => {
  const record = makeRecord('path-not-found')
  const other = makeRecord('path-not-found')
  other.sessionId = 's2'
  const records = [record, other]
  applyOutcomeToRecords(records, 's1', { type: 'turn-end', reason: 'completed' })
  assert.equal(record.outcome.closed, true)
  assert.equal(record.outcome.closedBy, 'turn-end')
  assert.equal(record.outcome.sameSpeciesAgain, false)
  assert.equal(other.outcome.closed, false)
})

function makeRecord(species) {
  return {
    id: 'r1',
    sessionId: 's1',
    species,
    outcome: { firstToolOk: null, sameSpeciesAgain: null, toolCallsSeen: 0, closed: false, closedBy: null },
  }
}

// ---------------------------------------------------------------------------
// Host wiring: switch, live injection, persistent record.

function withTempHome(fn) {
  const previous = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'error-museum-feedback-'))
  process.env.DSH_HOME = dir
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(dir, { recursive: true, force: true })
    })
}

function harness({ config = { feedback: true }, now = () => 1_700_000_000_000 } = {}) {
  const injected = []
  let counter = 0
  const agents = {
    get(id) {
      if (id !== 'sess-top') return undefined
      return { inject(message) { injected.push(message) } }
    },
  }
  const access = { get: (name) => (name === 'agents' ? agents : undefined) }
  const settings = normalizeConfig(config)
  const store = createFeedbackStore({ days: 30, now })
  const feedback = createFeedback(access, settings, store, {
    now,
    makeId: () => `rec-${++counter}`,
  })
  const session = {
    id: 'sess-top',
    header: { id: 'sess-top' },
    ownEvents: () => [],
  }
  return { feedback, store, settings, injected, session }
}

test('host: default is off; toggling on injects one frozen append-only message and records its outcome', async () => {
  await withTempHome(async () => {
    const off = harness({ config: {} })
    for (const event of [...failure('edit-no-match', 1), ...failure('edit-no-match', 2)]) off.feedback.observe(off.session, event)
    assert.equal(off.feedback.isEnabled(), false)
    assert.equal(off.injected.length, 0)

    off.feedback.setEnabled(true)
    assert.equal(off.feedback.isEnabled(), true)
    for (const event of [...failure('edit-no-match', 1), ...failure('edit-no-match', 2)]) off.feedback.observe(off.session, event)
    assert.equal(off.injected.length, 1)
    const message = off.injected[0]
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, FEEDBACK_SOURCE_KIND)
    assert.equal(message.source.rule, 'edit-no-match')
    assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content[0]))
    assert.equal(message.content[0].text, feedbackText('edit-no-match'))

    const records = off.feedback.records()
    assert.equal(records.length, 1)
    assert.equal(records[0].id, 'rec-1')
    assert.equal(records[0].species, 'edit-no-match')
    assert.equal(records[0].rule, 'edit-no-match')
    assert.equal(records[0].language, 'en')
    assert.equal(records[0].channel, 'agent.inject')
    assert.equal(records[0].outcome.closed, false)

    // Later events drive the outcome: the first next tool result succeeded, a
    // different species recurs, then the turn ends and closes the record.
    off.feedback.observe(off.session, call('next-1', 'edit', { n: 9 }, 1, 3))
    off.feedback.observe(off.session, result('next-1', 'ok', { isError: false, turn: 1, step: 3 }))
    let saved = off.feedback.records()[0]
    assert.equal(saved.outcome.firstToolOk, true)
    assert.equal(saved.outcome.toolCallsSeen, 1)
    assert.equal(saved.outcome.sameSpeciesAgain, null)
    off.feedback.observe(off.session, turnEnd(1))
    saved = off.feedback.records()[0]
    assert.equal(saved.outcome.closed, true)
    assert.equal(saved.outcome.closedBy, 'turn-end')
    assert.equal(saved.outcome.sameSpeciesAgain, false)

    await off.feedback.flush()
    // A new process reads the same state: switch and record survive.
    const reloaded = createFeedbackStore({ days: 30, now: () => 1_700_000_000_000 })
    const next = createFeedback({ get: () => undefined }, normalizeConfig({}), reloaded)
    assert.equal(next.isEnabled(), true)
    assert.equal(next.records().length, 1)
    assert.equal(next.records()[0].outcome.closed, true)
  })
})

test('host: subagent children are never injected', async () => {
  await withTempHome(async () => {
    const h = harness()
    const child = { id: 'sess-top', header: { id: 'sess-top', parentSession: 'parent', origin: 'subagent', delegationDepth: 1 }, ownEvents: () => [] }
    for (const event of [...failure('edit-no-match', 1), ...failure('edit-no-match', 2)]) h.feedback.observe(child, event)
    assert.equal(h.injected.length, 0)
    assert.equal(h.feedback.records().length, 0)
  })
})

test('host: switching off closes open records and stops further injections', async () => {
  await withTempHome(async () => {
    const h = harness()
    for (const event of [...failure('path-not-found', 1), ...failure('path-not-found', 2)]) h.feedback.observe(h.session, event)
    assert.equal(h.injected.length, 1)
    h.feedback.setEnabled(false)
    assert.equal(h.feedback.isEnabled(), false)
    assert.equal(h.feedback.records()[0].outcome.closed, true)
    assert.equal(h.feedback.records()[0].outcome.closedBy, 'disabled')
    h.feedback.setEnabled(true)
    for (const event of [...failure('edit-no-match', 1), ...failure('edit-no-match', 2)]) h.feedback.observe(h.session, event)
    assert.equal(h.injected.length, 2)
  })
})
