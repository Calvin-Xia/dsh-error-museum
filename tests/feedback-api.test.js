import assert from 'node:assert/strict'
import test from 'node:test'
import { registerApi } from '../src/host/api.js'

const peer = { id: 'admitted-browser-peer' }

function harness() {
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  let enabled = false
  const feedback = {
    isEnabled: () => enabled,
    defaultEnabled: () => false,
    cap: 3,
    records: () => [{ id: 'r1', species: 'edit-no-match', text: '<error-museum-context>…' }],
    setEnabled(value) {
      enabled = value === true
      return enabled
    },
    flush: async () => {},
  }
  for (const _dispose of registerApi(webServer, {}, {}, {}, { get: () => undefined }, feedback)) {
    /* drain the generator so every route is registered */
  }
  return { route: routes.get('/dsh-error-museum/api/feedback'), feedback }
}

function reply() {
  return {
    writableEnded: false,
    destroyed: false,
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body
      this.writableEnded = true
    },
  }
}

function request(method, headers = {}, payload) {
  return {
    method,
    url: '/dsh-error-museum/api/feedback',
    headers,
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield Buffer.from(JSON.stringify(payload))
    },
  }
}

test('feedback route: GET reports the switch off by default and the audit records', async () => {
  const { route } = harness()
  assert.ok(route)
  const res = reply()
  await route.handler(request('GET'), res, peer)
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.enabled, false)
  assert.equal(body.cap, 3)
  assert.equal(body.records.length, 1)
})

test('feedback route: only the panel header may toggle it, and the new state is returned', async () => {
  const { route, feedback } = harness()
  const denied = reply()
  await route.handler(request('POST', {}, { enabled: true }), denied, peer)
  assert.equal(denied.status, 403)
  assert.equal(feedback.isEnabled(), false)

  const res = reply()
  await route.handler(request('POST', { 'x-dsh-panel': 'error-museum' }, { enabled: true }), res, peer)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).enabled, true)
  assert.equal(feedback.isEnabled(), true)

  const off = reply()
  await route.handler(request('POST', { 'x-dsh-panel': 'error-museum' }, { enabled: false }), off, peer)
  assert.equal(JSON.parse(off.body).enabled, false)
  assert.equal(feedback.isEnabled(), false)
})

test('feedback route: a non-boolean enabled value is a bad request, and the fence still guards it', async () => {
  const { route } = harness()
  const bad = reply()
  await route.handler(request('POST', { 'x-dsh-panel': 'error-museum' }, { enabled: 'yes' }), bad, peer)
  assert.equal(bad.status, 400)
  assert.equal(JSON.parse(bad.body).code, 'BAD_REQUEST')

  const anonymous = reply()
  await route.handler(request('GET'), anonymous)
  assert.equal(anonymous.status, 403)
})
