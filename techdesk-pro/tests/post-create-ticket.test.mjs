import test from 'node:test'
import assert from 'node:assert/strict'
import { createLegacyPostCreateHandler } from '../lib/support/legacy.js'

const actor = 'dce1160d-f507-44eb-9792-c993ae6b9a8c', ticket = '37705d16-a77c-48c6-81c2-70b72502204c'
const request = (body = { ticketId: ticket }) => new Request('https://kocreit.com/api/ai/post-create-ticket', { method: 'POST', body: JSON.stringify(body) })
function fixture({ error, authError, failNudge } = {}) {
  const calls = [], scheduled = []
  const service = { async rpc(name, args) { calls.push({ name, args }); return error ? { error } : { data: { conversation: { id: ticket }, work: { state: 'queued', result: { private: 'PRIVATE_TOOL_OUTPUT' } } } } } }
  const handler = createLegacyPostCreateHandler({
    requireUser: async () => authError || { user: { id: actor, email_confirmed_at: 'confirmed' }, profile: { id: actor, role: 'client', organization_id: ticket }, service },
    scheduleWork(value) { scheduled.push(value); if (failNudge) throw new Error('nudge failed') }, logger: { error() {} },
  })
  return { handler, calls, scheduled }
}
test('legacy post-create enqueues the existing ticket through one atomic server command', async () => {
  const h = fixture(), response = await h.handler(request())
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(h.calls, [{ name: 'support_enqueue_ticket', args: { p_actor_id: actor, p_ticket_id: ticket } }])
  assert.equal(body.ticketSaved, true); assert.equal(body.queued, true)
  assert.equal(body.autoResolve.resolved, false)
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_TOOL_OUTPUT/)
})
test('legacy repeats use the same deterministic database event without another model route', async () => {
  const h = fixture(); await h.handler(request()); await h.handler(request())
  assert.deepEqual(h.calls[0], h.calls[1])
  assert.equal(h.calls.every((c) => c.name === 'support_enqueue_ticket'), true)
})
test('a nudge failure preserves a successful durable enqueue', async () => {
  const h = fixture({ failNudge: true }); assert.equal((await h.handler(request())).status, 200)
})
test('legacy unauthorized or malformed requests do not enqueue', async () => {
  const h = fixture({ authError: { error: 'Authentication required', status: 401 } })
  assert.equal((await h.handler(request())).status, 401); assert.equal(h.calls.length, 0)
  const g = fixture(); assert.equal((await g.handler(request({ ticketId: 'bad' }))).status, 400); assert.equal(g.calls.length, 0)
})
test('database tenant denial and enqueue failure cannot become saved-work claims', async () => {
  for (const [error, status] of [[{ code: '42501', message: 'support_forbidden PRIVATE' }, 403], [{ code: '08006', message: 'PRIVATE_DATABASE' }, 503]]) {
    const h = fixture({ error }), response = await h.handler(request()), body = await response.json()
    assert.equal(response.status, status); assert.equal(body.success, false); assert.equal(h.scheduled.length, 0)
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE/)
  }
})
