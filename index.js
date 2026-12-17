/**
 * Host half of dsh-error-museum (错误博物馆 / The Error Museum).
 *
 * The bundle exists to answer three questions about the last N days of this
 * profile's Sessions: which errors keep coming back, what happened right before
 * and after each one, and how the model actually handled it (retry verbatim,
 * change course, hand it back, stall, or name its own mistake). This entry
 * wires the HTTP surface the panel page calls; all corpus work lives in
 * `src/host/`, scoring in `src/analysis.js` and the exhibit classifier in
 * `src/museum.js`.
 */

import { registerApi } from './src/host/api.js'
import { createAuditStore } from './src/host/audit-store.js'
import { createCorpus } from './src/host/corpus.js'
import { createDigestStore } from './src/host/digest-store.js'
import { createFeedback } from './src/host/feedback.js'
import { createFeedbackStore } from './src/host/feedback-store.js'
import { createServiceAccess, normalizeConfig } from './src/host/services.js'

export function apply(ctx, config) {
  const settings = normalizeConfig(config)

  // Services the handlers read are optional and resolved per request. Binding
  // them through ctx.inject (not ctx.get) is what makes them visible from this
  // plugin's scope once they are published.
  const access = createServiceAccess(ctx)
  access.bind(['sessionQuery', 'llm', 'agentDefaultModel', 'connection', 'agents'])

  // Live feedback is not a Web feature. It listens to the post-commit Session
  // feed and queues append-only hints with agent.inject(); every profile that
  // runs Agents gets it, whether or not a webServer is ever published. Being
  // disabled by default, it costs one cheap listener check per event.
  const feedback = createFeedback(access, settings, createFeedbackStore({ days: settings.days }))
  ctx.effect(() => {
    const stopEvents = ctx.on('session/event', (session, event) => feedback.observe(session, event))
    const stopDisposed = ctx.on('session/disposed', (session) => feedback.forget(session?.id))
    return () => {
      stopEvents?.()
      stopDisposed?.()
      feedback.dispose()
    }
  }, 'dsh-error-museum: live feedback')

  // The HTTP surface is optional. ctx.inject waits for a webServer that may be
  // published after this plugin; probing ctx.get() at apply time would miss it.
  // A profile without webServer simply never enters this callback.
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.webServer
    if (!webServer || typeof webServer.register !== 'function') return
    const corpus = createCorpus(access, settings, createDigestStore())
    const audits = createAuditStore()
    // Give Cordis ownership of each route as soon as it is registered.
    scope.effect(function* () {
      yield () => corpus.clear()
      yield* registerApi(webServer, corpus, settings, audits, access, feedback)
    }, 'dsh-error-museum: http api')
  })
}
