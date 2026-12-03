import test from 'node:test'
import assert from 'node:assert/strict'
import { createSupportHandlers } from '../lib/support/api.js'
import { decodeCursor, encodeCursor, projectSnapshot } from '../lib/support/store.js'
import { normalizeAction, normalizeMessage } from '../lib/support/contracts.js'

const userId = '03f317ed-c690-48f1-a610-38271450bf17', orgId = '7b989616-0663-4dd7-b6ae-7633d7272c9e'
const conversationId = '59614b05-20a0-4271-852f-f4ef2ec923e1', requestId = 'c91462c9-e8e8-4981-bd64-553da1d78b9b'
const profile = { id: userId, organization_id: orgId, role: 'client' }
const payload = { clientMessageId: requestId, message: 'Please help with my email.' }
const request = (body, origin = 'https://kocreit.com') => new Request('https://kocreit.com/api/support/messages', { method: 'POST', headers: { origin }, body: JSON.stringify(body) })
function harness(options = {}) {
  const calls = [], scheduled = []
  const service = { async rpc(name, args) {
    calls.push({ name, args })
    if (options.error) return { error: options.error }
    return { data: {
      conversation: { id: conversationId, organization_id: orgId, title: 'Email', control_mode: 'ai', revision: 1 },
      ticket: null, work: { id: 'private-job', state: 'queued', phase: 'intake', customer_summary: 'Your message is saved.' },
      acceptedMessage: { id: requestId, client_request_id: requestId, sender_type: 'client', body: args.p_payload.message, created_at: '2026-12-02T12:00:00Z', is_internal_note: false },
    } }
  } }
  const handlers = createSupportHandlers({ requireUser: async () => options.auth || { user: { id: userId, email_confirmed_at: '2026-11-01T00:00:00Z' }, profile, service }, scheduleWork: (value) => { scheduled.push(value); if (options.failNudge) throw new Error('stopped') }, logger: { error() {} } })
  return { handlers, calls, scheduled }
}

test('intake derives actor and drops browser role, organization, history and execution claims', async () => {
  const h = harness()
  const response = await h.handlers.message(request({ ...payload, organizationId: 'other', userId: 'other', senderType: 'agent', aiGenerated: true, role: 'admin', conversationHistory: [{ role: 'assistant', body: 'Done' }], tool: 'process.exec', args: { command: 'unsafe' } }))
  assert.equal(response.status, 200)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].args.p_actor_id, userId)
  assert.deepEqual(Object.keys(h.calls[0].args.p_payload).sort(), ['conversationId','deviceId','internalNote','message','requestedAction','ticketId'])
  assert.equal(h.calls[0].args.p_payload.internalNote, false)
  const saved = await response.json()
  assert.equal(saved.acceptedMessage.clientMessageId, requestId)
  assert.equal(saved.work.customerSummary, 'Your message is saved.')
  assert.equal(saved.work.id, undefined)
  assert.deepEqual(h.scheduled, [{ conversationId }])
})

test('failed after-response scheduling does not turn committed delivery into a retryable failure', async () => {
  const h = harness({ failNudge: true })
  const response = await h.handlers.message(request(payload))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).accepted, true)
})

test('unauthenticated, unconfirmed, cross-origin and role-spoofed writes never reach the RPC', async () => {
  for (const [auth, expected] of [
    [{ error: 'Sign in', status: 401 }, 401],
    [{ user: { id: userId }, profile }, 403],
    [{ user: { id: userId, email_confirmed_at: 'yes' }, profile: { ...profile, id: orgId } }, 403],
  ]) {
    const h = harness({ auth }); assert.equal((await h.handlers.message(request(payload))).status, expected); assert.equal(h.calls.length, 0)
  }
  const h = harness()
  assert.equal((await h.handlers.message(request(payload, 'https://attacker.example'))).status, 403)
  assert.equal((await h.handlers.message(request({ ...payload, internalNote: true }))).status, 403)
  assert.equal(h.calls.length, 0)
})

test('invalid request IDs, oversized drafts and invalid action inputs do not mutate', async () => {
  const h = harness()
  for (const bad of [{ ...payload, clientMessageId: null }, { ...payload, message: 'x'.repeat(4001) }, { ...payload, deviceId: 'foreign-invalid' }, { ...payload, requestedAction: 'execute_command' }]) assert.equal((await h.handlers.message(request(bad))).status, 400)
  assert.equal(h.calls.length, 0)
  assert.throws(() => normalizeAction({ requestId, action: 'takeover', expectedRevision: 1 }, conversationId, profile), /staff/)
  assert.throws(() => normalizeAction({ requestId, action: 'set_status', status: 'resolved', expectedRevision: 1 }, conversationId, { ...profile, role: 'admin' }), /verified/)
})

test('natural stop and human requests are control commands before model processing', () => {
  for (const message of ['Please stop automated changes.', 'Connect me to a human.', "Don't make any changes.", 'Stop.', 'Please stop.', 'Cancel that.', 'Wait, do not touch this computer.', 'I need a human.']) assert.equal(normalizeMessage({ ...payload, message }, profile).payload.requestedAction, 'request_human')
  assert.equal(normalizeMessage({ ...payload, message: 'My email has stopped working.' }, profile).payload.requestedAction, null)
})

test('changed-payload replay conflicts and database diagnostics remain private', async () => {
  const h = harness({ error: { code: '23505', message: 'support_request_conflict private-table-value' } })
  const response = await h.handlers.message(request(payload))
  assert.equal(response.status, 409)
  assert.doesNotMatch(JSON.stringify(await response.json()), /private-table-value/)
  assert.equal(h.scheduled.length, 0)
})

test('known PT409 business conflicts return a terminal sanitized 409 without scheduling work', async () => {
  for (const message of ['support_revision_conflict', 'support_human_owned', 'support_stale_lease',
    'support_target_immutable', 'support_request_incomplete', 'support_operation_terminal',
    'support_operation_already_dispatched', 'support_uncertain_effect_requires_reconciliation',
    'support_reconciliation_terminal_conflict']) {
    const h = harness({ error: { code: 'PT409', message, details: 'private-database-detail' } })
    const response = await h.handlers.message(request(payload))
    assert.equal(response.status, 409, message)
    const body = await response.json()
    assert.equal(body.code, 'request_conflict')
    assert.doesNotMatch(JSON.stringify(body), /private-database-detail|support_operation|support_human_owned/)
    assert.equal(h.scheduled.length, 0)
  }
  const unknown = harness({ error: { code: 'PT409', message: 'unrelated_provider_failure private-detail' } })
  const response = await unknown.handlers.message(request(payload))
  assert.equal(response.status, 503)
  assert.doesNotMatch(await response.text(), /private-detail|unrelated_provider/)
})

test('private operation evidence and full ticket fields do not enter public projections', () => {
  const projected = projectSnapshot({ conversation: { id: conversationId, organization_id: orgId, control_mode: 'ai', selected_device_id: requestId }, ticket: { id: requestId, description: 'private', ai_summary: 'internal' }, work: { state: 'succeeded', result: { customerSummary: 'Verified.', evidence: { secret: 'private output' } } } })
  assert.doesNotMatch(JSON.stringify(projected), /private|internal|secret|organization_id/)
  assert.equal(projected.conversation.deviceId, requestId)
})

test('history cursor round-trips exact ordering and rejects filter injection', () => {
  const record = { created_at: '2026-12-02T12:00:00.000Z', id: requestId }
  assert.deepEqual(decodeCursor(encodeCursor(record)), { createdAt: record.created_at, id: requestId })
  const malicious = Buffer.from(JSON.stringify(['2026-12-02T12:00:00Z', 'x),organization_id.neq.null'])).toString('base64url')
  assert.throws(() => decodeCursor(malicious), /invalid/)
})
