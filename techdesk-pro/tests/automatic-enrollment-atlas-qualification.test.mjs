import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { AUTOMATIC_QA } from '../scripts/qualify-automatic-enrollment-customer.mjs'
import { ATLAS_QA, newAtlasState, validateAtlasState, validateAtlasRequest, uiDeliveryState,
  assertReadOnlyDatabaseRequest, canonicalResultSha256, validateAtlasSnapshot, correlateAtlasProof } from '../scripts/qualify-automatic-enrollment-atlas.mjs'

function request() {
  return { conversationId: null, ticketId: null, message: ATLAS_QA.message, requestedAction: null,
    deviceId: ATLAS_QA.deviceId, clientMessageId: randomUUID() }
}
function fixture() {
  const state = newAtlasState()
  state.request = request(); state.conversationId = randomUUID(); state.acceptedMessageId = randomUUID(); state.bindingId = ATLAS_QA.bindingId
  const jobId = randomUUID(), ticketId = randomUUID(), invocationId = randomUUID()
  const conversation = { id: state.conversationId, organization_id: AUTOMATIC_QA.organizationId,
    created_by: AUTOMATIC_QA.userId, selected_device_id: ATLAS_QA.deviceId, control_mode: 'ai', ticket_id: ticketId }
  const message = { id: state.acceptedMessageId, organization_id: AUTOMATIC_QA.organizationId, conversation_id: state.conversationId,
    sender_id: AUTOMATIC_QA.userId, sender_type: 'client', body: ATLAS_QA.message, is_internal_note: false,
    client_request_id: state.request.clientMessageId }
  const jobs = [{ id: jobId, organization_id: AUTOMATIC_QA.organizationId, conversation_id: state.conversationId,
    source_message_id: state.acceptedMessageId, ticket_id: ticketId, device_id: ATLAS_QA.deviceId,
    device_binding_id: state.bindingId, checkpoint: { decision: { runbookId: 'health_diagnostics' } },
    state: 'waiting_customer', result: { code: 'HEALTH_OBSERVED', verified: false,
      evidence: { runbookId: 'health_diagnostics', pcDeviceId: ATLAS_QA.pcDeviceId, deviceId: ATLAS_QA.deviceId,
        bindingId: state.bindingId, jobId } } }]
  const ticket = { id: ticketId, organization_id: AUTOMATIC_QA.organizationId, status: 'waiting_on_client' }
  const operations = ATLAS_QA.tools.map(tool => {
    const id = randomUUID(), pc_request_id = randomUUID()
    const result = tool === 'system.health' ? { ok: true, mode: 'observe', nested: { b: 2, a: 1 } }
      : { platform: 'darwin', hostname: 'PRIVATE_QA_HOST', home: '/PRIVATE/HOME', uptimeSeconds: 42 }
    return { id, organization_id: AUTOMATIC_QA.organizationId, job_id: jobId, device_binding_id: state.bindingId,
      pc_device_id: ATLAS_QA.pcDeviceId, pc_request_id, runbook_id: 'health_diagnostics', tool,
      step_key: 'health_diagnostics:' + tool.split('.')[1] + ':' + invocationId, args: {}, mutating: false, state: 'completed',
      receipt: { deviceId: ATLAS_QA.pcDeviceId, requestId: pc_request_id, state: 'completed', pending: false, result } }
  })
  const nativeReceipt = { version: 1, scope: 'isolated_atlas_diagnostic_delivery', state: 'completed',
    organizationId: AUTOMATIC_QA.organizationId, enrollmentId: ATLAS_QA.enrollmentId,
    deviceId: ATLAS_QA.pcDeviceId, kocreDeviceId: ATLAS_QA.deviceId, runtimeClosed: true,
    integrationId: AUTOMATIC_QA.integrationId, attemptId: randomUUID(),
    nativeExecutedThisRun: true, operations: operations.map(row => ({ requestId: row.pc_request_id, tool: row.tool,
      argsSha256: canonicalResultSha256({}), resultSha256: canonicalResultSha256(row.receipt.result), acknowledged: true, verified: true })) }
  return { state, conversation, message, jobs, operations, ticket, nativeReceipt }
}

test('one positive customer request has the exact pinned target and no alternate action or existing parent', () => {
  const value = request()
  assert.deepEqual(validateAtlasRequest(value), value)
  for (const patch of [{ deviceId: randomUUID() }, { message: 'Do not run commands.' }, { requestedAction: 'request_human' },
    { conversationId: randomUUID() }, { ticketId: randomUUID() }, { internalNote: true }, { clientMessageId: 'invalid' }]) {
    assert.throws(() => validateAtlasRequest({ ...value, ...patch }), /atlas_customer_payload_changed/)
  }
})

test('saved UI delivery retains its original UUID and parents while unsafe incomplete state refuses', () => {
  const value = request(), state = newAtlasState()
  state.request = value
  const delivery = uiDeliveryState(value)
  assert.equal(delivery.path, '/api/support/messages')
  assert.equal(delivery.payload.clientMessageId, value.clientMessageId)
  assert.equal(delivery.payload.conversationId, null)
  assert.deepEqual(uiDeliveryState(JSON.parse(JSON.stringify(value))), delivery)
  assert.deepEqual(validateAtlasState(JSON.parse(JSON.stringify(state))), state)
  assert.throws(() => validateAtlasState({ ...state, conversationId: randomUUID() }), /atlas_saved_receipt_incomplete/)
  assert.throws(() => validateAtlasState({ ...state, deviceId: randomUUID() }), /atlas_saved_state_identity_changed/)
  assert.throws(() => validateAtlasState({ ...state, completedAt: new Date().toISOString() }), /atlas_saved_completion_incomplete/)
})

test('authorized database client is constrained to read-only exact-project table requests', () => {
  const base = 'https://' + AUTOMATIC_QA.project + '.supabase.co/rest/v1/'
  assert.equal(assertReadOnlyDatabaseRequest(base + 'technician_operations?select=id').pathname, '/rest/v1/technician_operations')
  for (const [url, init] of [[base + 'technician_operations', { method: 'POST', body: '{}' }],
    [base + 'rpc/support_submit_message', { method: 'GET' }], [base + 'profiles', { method: 'PATCH' }],
    ['https://another.example/rest/v1/profiles', {}], [base + 'profiles', { body: 'unexpected' }],
    ['https://' + AUTOMATIC_QA.project + '.supabase.co/auth/v1/admin/users', {}]]) {
    assert.throws(() => assertReadOnlyDatabaseRequest(url, init), /atlas_database_mutation_or_target_denied/)
  }
})

test('real worker and both exact native result packets correlate without publishing private inventory', () => {
  const data = fixture(), proof = correlateAtlasProof(data)
  assert.equal(proof.resultCode, 'HEALTH_OBSERVED')
  assert.equal(proof.resolved, false)
  assert.equal(proof.operations.length, 2)
  assert(proof.operations.every(row => row.nativeDeliveryAcknowledged))
  assert(!JSON.stringify(proof).includes('PRIVATE_QA_HOST'))
  assert(!JSON.stringify(proof).includes('/PRIVATE/HOME'))
  assert.equal(canonicalResultSha256({ b: 2, a: 1 }), canonicalResultSha256({ a: 1, b: 2 }))
})

test('correlation refuses wrong identity, duplicates, mutation, resolution claims and changed native results', () => {
  const changes = [
    data => { data.jobs.push({ ...data.jobs[0], id: randomUUID() }) },
    data => { data.jobs[0].device_binding_id = randomUUID() },
    data => { data.jobs[0].source_message_id = randomUUID() },
    data => { data.conversation.selected_device_id = randomUUID() },
    data => { data.ticket.status = 'resolved' },
    data => { data.operations[0].mutating = true },
    data => { data.operations[0].receipt.requestId = randomUUID() },
    data => { data.operations[1].pc_request_id = data.operations[0].pc_request_id },
    data => { data.operations[1].step_key = 'health_diagnostics:info:' + randomUUID() },
    data => { data.nativeReceipt.operations[0].resultSha256 = 'a'.repeat(64) },
    data => { data.nativeReceipt.operations[0].acknowledged = false },
    data => { data.nativeReceipt.operations[0].verified = false },
    data => { data.nativeReceipt.runtimeClosed = false },
    data => { data.nativeReceipt.kocreDeviceId = randomUUID() },
    data => { data.nativeReceipt.enrollmentId = randomUUID() },
    data => { data.nativeReceipt.nativeExecutedThisRun = false },
    // Native fields inside receipt.result are not transport wrappers to strip.
    data => { data.operations[0].receipt.result.requestId = randomUUID() },
  ]
  for (const change of changes) { const data = fixture(); change(data); assert.throws(() => correlateAtlasProof(data), /atlas_/) }
})

test('customer readback must contain the one original accepted message and exact selected device', () => {
  const { state } = fixture()
  const snapshot = { conversation: { id: state.conversationId, deviceId: ATLAS_QA.deviceId, controlMode: 'ai' },
    messages: [{ id: state.acceptedMessageId, clientMessageId: state.request.clientMessageId,
      senderType: 'client', senderId: AUTOMATIC_QA.userId, body: ATLAS_QA.message }] }
  assert.equal(validateAtlasSnapshot(snapshot, state), snapshot)
  assert.throws(() => validateAtlasSnapshot({ ...snapshot, conversation: { ...snapshot.conversation, deviceId: randomUUID() } }, state), /atlas_customer_conversation_changed/)
  assert.throws(() => validateAtlasSnapshot({ ...snapshot, messages: [] }, state), /atlas_customer_message_receipt_changed/)
  assert.throws(() => validateAtlasSnapshot({ ...snapshot, messages: [...snapshot.messages, snapshot.messages[0]] }, state), /atlas_customer_message_receipt_changed/)
})
