import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.js'
import { createCorpus } from '../src/host/corpus.js'
import { normalizeConfig } from '../src/host/services.js'

test('Cordis unmount and remount release all five HTTP routes', async () => {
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
    assert.equal(routes.size, 5)
    assert.ok(routes.has('/dsh-error-museum/api/report'))
    await fiber.dispose()
    assert.equal(routes.size, 0)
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
