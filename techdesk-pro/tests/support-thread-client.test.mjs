import test from 'node:test'
import assert from 'node:assert/strict'
import { submitSupportCommand, submitSupportBatch, readSupportState, mergeSupportMessages, mergeSupportSnapshot, acknowledgedPendingMessage, conversationPresentation, workPresentation } from '../lib/support-thread-client.mjs'

function storage() {
  const data = new Map()
  return { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) }
}
const accepted = extra => new Response(JSON.stringify({ accepted: true, ...extra }), { status: 200 })

test('an uncertain message survives browser-state rehydration and retries the original UUID and payload', async () => {
  const store = storage(), key = 'retry-message'
  const calls = []
  const options = { storage: store, key, path: '/api/support/messages', idField: 'clientMessageId', payload: { message: 'Email is disconnected', conversationId: null }, uuid: () => 'original-id' }
  await assert.rejects(submitSupportCommand({ ...options, fetchImpl: async (_path, request) => { calls.push(JSON.parse(request.body)); throw new Error('Connection lost after commit') } }), /not been confirmed/)
  const restored = JSON.parse(store.getItem(key))
  assert.equal(restored.payload.clientMessageId, 'original-id')
  await submitSupportCommand({ ...options, uuid: () => 'must-not-be-used', fetchImpl: async (_path, request) => { calls.push(JSON.parse(request.body)); return accepted({ acceptedMessage: { id: 'saved-id' } }) } })
  assert.deepEqual(calls[1], calls[0])
  assert.equal(readSupportState(store, key), null)
})

test('changing an unconfirmed message cannot silently reuse its idempotency UUID', async () => {
  const store = storage(), key = 'changed-message'
  const options = { storage: store, key, path: '/api/support/messages', idField: 'clientMessageId', payload: { message: 'First issue' }, uuid: () => 'message-id' }
  await assert.rejects(submitSupportCommand({ ...options, fetchImpl: async () => { throw new Error('offline') } }))
  let called = false
  await assert.rejects(submitSupportCommand({ ...options, payload: { message: 'Different issue' }, fetchImpl: async () => { called = true; return accepted() } }), /previous submission/)
  assert.equal(called, false)
})

test('an action replay keeps its original revision after a newer snapshot arrives', async () => {
  const store = storage(), key = 'replay-action'
  const options = { storage: store, key, path: '/api/support/conversations/c/actions', payload: { action: 'request_human', expectedRevision: 2 }, uuid: () => 'action-id' }
  await assert.rejects(submitSupportCommand({ ...options, fetchImpl: async () => { throw new Error('timeout') } }))
  await submitSupportCommand({ ...options, payload: { action: 'request_human', expectedRevision: 7 }, fetchImpl: async (_path, request) => {
    assert.equal(JSON.parse(request.body).expectedRevision, 2)
    return accepted()
  } })
})

test('a saved message with delayed or failed AI is accepted and must not be retried as delivery', async () => {
  const store = storage(), key = 'saved-with-ai-failure'
  const result = await submitSupportCommand({ storage: store, key, path: '/api/support/messages', payload: { message: 'Help' }, uuid: () => 'saved-request',
    fetchImpl: async () => accepted({ acceptedMessage: { id: 'saved' }, work: { state: 'failed', customerSummary: 'Support can continue from your saved request.' } }) })
  assert.equal(result.acceptedMessage.id, 'saved')
  assert.equal(readSupportState(store, key), null)
})

test('explicit validation rejection permits an edited submission with a new UUID', async () => {
  const store = storage(), key = 'rejected'
  const options = { storage: store, key, path: '/api/support/messages', payload: { message: 'Invalid' }, uuid: () => 'old' }
  await assert.rejects(submitSupportCommand({ ...options, fetchImpl: async () => new Response(JSON.stringify({ error: 'Please select a valid target.' }), { status: 400 }) }))
  assert.equal(readSupportState(store, key), null)
  await submitSupportCommand({ ...options, payload: { message: 'Corrected' }, uuid: () => 'new', fetchImpl: async (_path, request) => {
    assert.equal(JSON.parse(request.body).requestId, 'new')
    return accepted()
  } })
})

test('snapshot and receipt reconciliation deduplicates saved messages and preserves chronology', () => {
  const first = { id: '1', createdAt: '2026-12-02T10:00:00Z', body: 'Question' }
  const second = { id: '2', clientMessageId: 'client-2', createdAt: '2026-12-02T10:01:00Z', body: 'Follow-up', isInternalNote: false }
  assert.deepEqual(mergeSupportMessages([second], [first, second]), [first, second])
  assert.equal(acknowledgedPendingMessage({ payload: { clientMessageId: 'client-2' } }, [first, second]), true)
  assert.equal(acknowledgedPendingMessage({ payload: { clientMessageId: 'other' } }, [second]), false)
})

test('authored messages precede system receipts at the same timestamp with deterministic ID fallback', () => {
  const createdAt = '2026-12-03T00:00:00Z'
  const olderReceipt = { id: '0', senderType: 'system', createdAt: '2026-12-02T23:59:59Z' }
  const customer = { id: 'z', senderType: 'client', createdAt, body: 'Please fix this issue.' }
  const agent = { id: 'y', senderType: 'agent', createdAt, body: 'A recorded support reply.' }
  const receipt = { id: 'a', senderType: 'system', createdAt, body: 'Saved.' }
  const secondReceipt = { id: 'b', senderType: 'system', createdAt, body: 'Request opened.' }
  const input = [secondReceipt, customer, receipt, agent, olderReceipt]
  const expected = [olderReceipt, agent, customer, receipt, secondReceipt]
  assert.deepEqual(mergeSupportMessages([], input), expected)
  assert.deepEqual(mergeSupportMessages([], [...input].reverse()), expected)
})

test('human ownership takes precedence over an old running-job display without claiming cancellation', () => {
  const presentation = workPresentation({ conversation: { controlMode: 'human' }, work: { state: 'running', customerSummary: 'An earlier operation is being reconciled.' } })
  assert.equal(presentation.label, 'With Kocre support')
  assert.equal(presentation.summary, 'An earlier operation is being reconciled.')
})

test('customer completion supersedes a previous human-queue summary without changing ownership, job history or reopen actions', () => {
  for (const status of ['resolved', 'closed']) {
    const snapshot = Object.freeze({
      ticket: Object.freeze({ status }),
      conversation: Object.freeze({ controlMode: 'human' }),
      work: Object.freeze({ state: 'human_owned', customerSummary: 'This request is in the Kocre human support queue.' }),
      availableActions: Object.freeze(['still_broken']),
    })
    const presentation = workPresentation(snapshot)
    assert.equal(presentation.label, status === 'resolved' ? 'Resolved' : 'Closed')
    assert.match(presentation.summary, /Still broken.*reopen this same request/)
    assert.doesNotMatch(presentation.summary, /support queue/)
    assert.equal(snapshot.conversation.controlMode, 'human')
    assert.equal(snapshot.work.state, 'human_owned')
    assert.deepEqual(snapshot.availableActions, ['still_broken'])
  }
})

test('linked ticket title and terminal status lead customer displays while active human ownership and unlinked conversation titles remain accurate', () => {
  const conversation = Object.freeze({ title: 'A general restart question', controlMode: 'human' })
  for (const status of ['resolved', 'closed']) {
    const ticket = Object.freeze({ title: 'Outlook desktop disconnected; webmail works', status })
    assert.deepEqual(conversationPresentation({ conversation, ticket }), {
      title: ticket.title, statusLabel: status === 'resolved' ? 'Resolved' : 'Closed',
    })
    assert.equal(conversation.controlMode, 'human')
  }
  assert.equal(conversationPresentation({ conversation, ticket: { title: 'Outlook issue', status: 'open' } }).statusLabel, 'With Kocre support')
  assert.deepEqual(conversationPresentation({ conversation: { title: 'A general question', controlMode: 'ai' } }), { title: 'A general question', statusLabel: 'Conversation' })
})

test('a late GET cannot undo a confirmed takeover and polling cannot reset older-history pagination', () => {
  const current = { conversation: { id: 'conversation', revision: 5, controlMode: 'human' }, nextBefore: 'older-page' }
  assert.equal(mergeSupportSnapshot(current, { conversation: { id: 'conversation', revision: 4, controlMode: 'ai' } }), current)
  assert.equal(mergeSupportSnapshot(current, { conversation: { id: 'conversation', revision: 6, controlMode: 'human' }, nextBefore: 'first-page' }, { preserveCursor: true }).nextBefore, 'older-page')
  assert.equal(mergeSupportSnapshot(current, { nextBefore: null }, { older: true }).nextBefore, null)
})

test('an incomplete successful HTTP receipt retains the UUID until the expected saved identity is confirmed', async () => {
  const store = storage(), key = 'incomplete-receipt'
  await assert.rejects(submitSupportCommand({ storage: store, key, path: '/api/support/tickets', payload: { title: 'Help' }, uuid: () => 'retained-id',
    validateReceipt: result => Boolean(result.ticket?.id), fetchImpl: async () => accepted({ ticket: null }) }))
  assert.equal(readSupportState(store, key).payload.requestId, 'retained-id')
})

test('a partly saved batch retains its original UUID, selected requests and resolution evidence for retry', async () => {
  const store = storage(), key = 'partial-batch', calls = []
  const payload = { action: 'mark_resolved', ticketIds: ['ticket-1', 'ticket-2'], resolutionNote: 'Verified the corrected configuration for both requests.' }
  const options = { storage: store, key, payload, uuid: () => 'batch-id' }
  const partial = await submitSupportBatch({ ...options, fetchImpl: async (_path, request) => {
    calls.push(JSON.parse(request.body))
    return new Response(JSON.stringify({ requestId: 'batch-id', success: false, failedCount: 1, results: [
      { ticketId: 'ticket-1', ok: true }, { ticketId: 'ticket-2', ok: false, reason: 'Outcome unconfirmed', retryable: true },
    ] }))
  } })
  assert.equal(partial.success, false)
  assert.equal(readSupportState(store, key).payload.requestId, 'batch-id')
  await submitSupportBatch({ ...options, payload: readSupportState(store, key).payload, uuid: () => 'must-not-change', fetchImpl: async (_path, request) => {
    calls.push(JSON.parse(request.body))
    return new Response(JSON.stringify({ requestId: 'batch-id', success: true, failedCount: 0, results: [{ ticketId: 'ticket-1', ok: true }, { ticketId: 'ticket-2', ok: true }] }))
  } })
  assert.deepEqual(calls[1], calls[0])
  assert.equal(readSupportState(store, key), null)
})

test('an uncertain batch cannot silently substitute a changed selection', async () => {
  const store = storage(), key = 'changed-batch'
  const options = { storage: store, key, payload: { action: 'mark_waiting_on_client', ticketIds: ['original'] }, uuid: () => 'batch-id' }
  await assert.rejects(submitSupportBatch({ ...options, fetchImpl: async () => { throw new Error('response lost') } }))
  let called = false
  await assert.rejects(submitSupportBatch({ ...options, payload: { action: 'mark_waiting_on_client', ticketIds: ['different'] }, fetchImpl: async () => { called = true } }), /previous submission/)
  assert.equal(called, false)
})

test('known batch failures are reviewable outcomes while incomplete per-ticket receipts stay pending', async () => {
  const store = storage(), key = 'batch-reviewed'
  const options = { storage: store, key, payload: { action: 'mark_resolved', ticketIds: ['ticket-1'] }, uuid: () => 'batch-id' }
  const result = await submitSupportBatch({ ...options, fetchImpl: async () => new Response(JSON.stringify({ requestId: 'batch-id', success: false, failedCount: 1, results: [{ ticketId: 'ticket-1', ok: false, reason: 'Review current revision.', retryable: false }] })) })
  assert.equal(result.results[0].reason, 'Review current revision.')
  assert.equal(readSupportState(store, key), null)
  await assert.rejects(submitSupportBatch({ ...options, fetchImpl: async () => new Response(JSON.stringify({ requestId: 'batch-id', success: true, failedCount: 0, results: [] })) }), /not been confirmed/)
  assert.equal(readSupportState(store, key).payload.requestId, 'batch-id')
})
