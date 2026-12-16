import assert from 'node:assert/strict'
import test from 'node:test'
import { createFence, registerApi } from '../src/host/api.js'

const peer = { id: 'admitted-browser-peer' }
const hostHeaders = { host: '127.0.0.1:4445' }

test('a Desktop-proxied request is allowed after the Host admits its Peer', () => {
  // DSH Desktop's dsh-app://app proxy strips host/origin/cookie/sec-fetch-site
  // and injects the Host credential. The handler still receives the admitted
  // Peer from WebServer, which is the proof the request is authenticated.
  const fence = createFence({ get: () => undefined })
  assert.equal(fence({ headers: { cookie: 'dsh-auth-replaced' } }, peer), undefined)
})

test('an unauthenticated request without fetch metadata is still refused', () => {
  const fence = createFence({ get: () => undefined })
  assert.equal(fence({ headers: hostHeaders }), 403)
})

test('browser fetch metadata remains a fallback when no Peer is supplied', () => {
  const fence = createFence({ get: () => undefined })
  assert.equal(fence({ headers: { ...hostHeaders, 'sec-fetch-site': 'same-origin' } }), undefined)
  assert.equal(fence({ headers: { ...hostHeaders, 'sec-fetch-site': 'none' } }), undefined)
  assert.equal(fence({ headers: { ...hostHeaders, 'sec-fetch-site': 'same-site' } }), 403)
})

test('cross-site and foreign-origin requests are refused even with a Peer', () => {
  const fence = createFence({ get: () => undefined })
  assert.equal(fence({ headers: { ...hostHeaders, 'sec-fetch-site': 'cross-site' } }, peer), 403)
  assert.equal(
    fence({ headers: { ...hostHeaders, origin: 'http://evil.example', 'sec-fetch-site': 'same-origin' } }, peer),
    403,
  )
})

test('a legacy connection rejection still wins when the optional service exposes it', () => {
  const fence = createFence({
    get: (name) => (name === 'connection' ? { requestRejection: () => 403 } : undefined),
  })
  assert.equal(fence({ headers: hostHeaders }, peer), 403)
})

test('a registered route accepts the Desktop-forwarded request shape with its Peer', async () => {
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const corpus = { async report() { return { totals: {}, warnings: [] } } }
  for (const _dispose of registerApi(webServer, corpus, {}, {}, { get: () => undefined })) {
    /* drain the generator so every route is registered */
  }
  const route = routes.get('/dsh-error-museum/api/report')
  assert.ok(route)
  const res = {
    writableEnded: false,
    destroyed: false,
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) {
      this.body = body
      this.writableEnded = true
    },
  }
  const req = { method: 'GET', url: '/dsh-error-museum/api/report?days=30', headers: {} }
  await route.handler(req, res, peer)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).ok, true)

  const denied = { ...res, writableEnded: false, destroyed: false, status: 0, body: '' }
  await route.handler(req, denied)
  assert.equal(denied.status, 403)
  assert.equal(JSON.parse(denied.body).code, 'FORBIDDEN')
})
