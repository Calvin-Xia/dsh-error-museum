import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.js'
import { createCorpus } from '../src/host/corpus.js'
import { normalizeConfig } from '../src/host/services.js'

test('Cordis unmount and remount release all six HTTP routes', async () => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.equal(routes.has(route.path), false)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  for (let i = 0; i < 2; i++) {
    const fiber = await ctx.plugin(plugin)
    assert.equal(routes.size, 6)
    assert.ok(routes.has('/dsh-error-museum/api/report'))
    assert.ok(routes.has('/dsh-error-museum/api/feedback'))
    await fiber.dispose()
    assert.equal(routes.size, 0)
  }
})

test('the plugin activates without a webServer: live feedback does not need the panel', async () => {
  const ctx = new Context()
  const fiber = await ctx.plugin(plugin, { feedback: false })
  // The listener is registered on the plugin context even though no webServer
  // was ever provided; emitting a Session event must be harmless while off.
  assert.doesNotThrow(() => ctx.emit('session/event', { id: 's1', header: { id: 's1' } }, { type: 'turn/start', data: { turn: 1 } }))
  await fiber.dispose()
})

test('Cordis wiring: an enabled Session failure reaches the live Agent through agent.inject()', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'error-museum-cordis-'))
  process.env.DSH_HOME = home
  try {
    const ctx = new Context()
    const injected = []
    ctx.provide('agents', { get: (id) => (id === 's-live' ? { inject: (message) => injected.push(message) } : undefined) })
    const fiber = await ctx.plugin(plugin, { feedback: true })
    const session = { id: 's-live', header: { id: 's-live' }, ownEvents: () => [] }
    const fail = (n) => [
      { type: 'tool/call', data: { callId: `c${n}`, name: 'edit', arguments: JSON.stringify({ n }), turn: 1, step: n } },
      {
        type: 'tool/result',
        data: {
          turn: 1,
          step: n,
          message: { role: 'tool', toolCallId: `c${n}`, isError: true, content: [{ type: 'text', text: 'Error: String to replace not found in file' }] },
        },
      },
    ]
    ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
    ctx.emit('session/event', session, fail(1)[0])
    ctx.emit('session/event', session, fail(1)[1])
    assert.equal(injected.length, 0)
    ctx.emit('session/event', session, fail(2)[0])
    ctx.emit('session/event', session, fail(2)[1])
    assert.equal(injected.length, 1)
    assert.equal(injected[0].role, 'user')
    assert.equal(injected[0].source.kind, 'error-museum-feedback')
    assert.equal(injected[0].source.rule, 'edit-no-match')
    await fiber.dispose()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

function corpusWith(records, readSession) {
  const query = { async listSessions() { return records }, readSession }
  const store = { async open() {}, size: () => 0, set() {}, async flush() {} }
  return createCorpus({ get: () => query }, normalizeConfig({}), store)
}

test('a new profile and an empty time window return a valid empty report', async () => {
  for (const records of [[], [{ header: { id: 'old', createdAt: 1 } }]]) {
    const report = await corpusWith(records, assert.fail).report()
    assert.equal(report.scope.inWindow, 0)
    assert.equal(report.totals.sessions, 0)
    assert.equal(report.totals.toolFailures, 0)
  }
})

test('unreadable in-window sessions still produce an error', async () => {
  const records = [{ live: true, header: { id: 'bad', createdAt: Date.now() } }]
  const corpus = corpusWith(records, async () => { throw new Error('broken log') })
  await assert.rejects(corpus.report(), { code: 'SESSION_READ_FAILED' })
})

test('readSession snapshots exclude inherited failures', async () => {
  const header = { id: 'live', createdAt: Date.now() }
  const failure = { type: 'tool/result', data: { message: { toolCallId: 'c', isError: true, content: [] } } }
  const corpus = corpusWith([{ live: true, header }], async () => ({
    session: header,
    inheritedEventCount: 1,
    events: [
      { ...failure, seq: 0 },
      { type: 'tool/call', seq: 1, data: { callId: 'c', name: 'read', arguments: {} } },
      { ...failure, seq: 2 },
    ],
  }))
  const report = await corpus.report()
  assert.equal(report.totals.toolCalls, 1)
  assert.equal(report.totals.toolFailures, 1)
})
