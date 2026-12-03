import test from 'node:test'
import assert from 'node:assert/strict'
import { batchTicketRequestId } from '../lib/ghost/batch.js'
import { aiDatabase, loadAiRoute, request } from './helpers/ai-route-harness.mjs'

const ids = {
  batch: '71ee3dcd-cb81-4e31-8cdc-a670452d8df3',
  ticket: 'c7c1b232-6204-4793-b7a0-c5c409cc71c6',
  second: 'cb6bb0ca-e199-485b-a820-d58eed5b516f',
  conversation: 'cda1c3f5-3b43-4932-a3dc-5a9a662684c9',
  secondConversation: '4b673dbb-6c91-4f55-94bc-75e0e74f92d6',
  draft: '1626c5b7-3735-4fdc-b250-997c62ad14b3',
}
const note = 'Verified a successful test print with the customer for this request.'
const batch = (action = 'mark_resolved', extra = {}) => ({ action, requestId: ids.batch, ticketIds: [ids.ticket], resolutionNote: note, ...extra })
const knowledge = {
  id: ids.draft, ticket_id: ids.ticket, status: 'draft', title: 'Restore the print service',
  short_summary: 'Restored the stopped service and verified a successful print.',
  problem: 'The workstation could not print.', likely_cause: 'The service had stopped.',
  steps_taken: ['Checked service state.', 'Started the service.', 'Verified a successful print.'],
  reusable_fix_guidance: 'Inspect service state before restarting and verify the requested print.',
  future_prevention_note: 'Review failure logs if the service stops again.',
}

async function fixture({ status = 'open', role = 'admin', authError, draft = knowledge } = {}) {
  const db = aiDatabase({
    tickets: [{ id: ids.ticket, status }, { id: ids.second, status: 'open' }],
    kb_sop_drafts: draft ? [draft] : [], kb_articles: [], support_requests: [],
  })
  const rpcCalls = [], effects = []
  const snapshots = new Map([
    [ids.ticket, { conversation: { id: ids.conversation, revision: 7, control_mode: 'ai' }, ticket: { id: ids.ticket, status } }],
    [ids.second, { conversation: { id: ids.secondConversation, revision: 4, control_mode: 'ai' }, ticket: { id: ids.second, status: 'open' } }],
  ])
  const fault = { loseAfterCommit: false, denyTicket: null, corruptReceipt: false }
  db.rpc = async (name, args) => {
    rpcCalls.push({ name, args: structuredClone(args) })
    if (name === 'support_ensure_conversation') {
      if (args.p_ticket_id === fault.denyTicket) return { data: null, error: { code: '42501', message: 'private database diagnostics' } }
      const value = snapshots.get(args.p_ticket_id)
      return value ? { data: structuredClone(value), error: null } : { data: null, error: { code: 'P0002', message: 'support_not_found' } }
    }
    assert.equal(name, 'support_action', 'status changes must use the authoritative action RPC')
    const old = db.tables.support_requests.find((row) => row.actor_id === args.p_actor_id && row.request_id === args.p_request_id)
    if (old) {
      if (JSON.stringify(old.payload) !== JSON.stringify(args.p_payload)) return { data: null, error: { code: '23505', message: 'support_request_conflict' } }
      return { data: structuredClone(old.response), error: null }
    }
    const current = [...snapshots.values()].find((value) => value.conversation.id === args.p_payload.conversationId)
    if (!current || current.conversation.revision !== args.p_payload.expectedRevision) return { data: null, error: { code: 'PT409', message: 'support_revision_conflict' } }
    effects.push(structuredClone(args))
    current.ticket.status = args.p_payload.status
    current.conversation.control_mode = 'human'
    current.conversation.revision++
    db.tables.support_requests.push({ actor_id: args.p_actor_id, request_id: args.p_request_id, kind: 'action', payload: structuredClone(args.p_payload), response: structuredClone(current) })
    if (fault.loseAfterCommit) {
      fault.loseAfterCommit = false
      return { data: null, error: { code: 'CONNECTION_RESET', message: 'private database transport diagnostic' } }
    }
    return { data: fault.corruptReceipt ? { ...current, ticket: { id: ids.second, status: current.ticket.status } } : structuredClone(current), error: null }
  }
  const route = await loadAiRoute('ai/ghost-batch-action', { db, role, authError })
  const post = async (value) => { const response = await route.POST(request(value, 'ai/ghost-batch-action')); return { status: response.status, body: await response.json() } }
  return { ...route, db, post, rpcCalls, effects, fault, snapshots }
}

test('batch status actions require staff before any database work', async () => {
  for (const options of [{ role: 'client' }, { authError: { error: 'Authentication required.', status: 401 } }]) {
    const qa = await fixture(options)
    const result = await qa.post(batch())
    assert.ok([401, 403].includes(result.status))
    assert.deepEqual(qa.rpcCalls, [])
    assert.deepEqual(qa.db.operations, [])
    assert.deepEqual(qa.calls, [])
  }
})

test('legacy missing identity, invalid targets and blank resolution evidence are rejected before writes', async () => {
  for (const value of [
    batch('mark_resolved', { requestId: undefined }),
    batch('mark_resolved', { requestId: 'not-a-uuid' }),
    batch('mark_resolved', { ticketIds: ['not-a-uuid'] }),
    batch('mark_resolved', { ticketIds: [ids.ticket, ids.ticket] }),
    batch('mark_resolved', { resolutionNote: undefined }),
    batch('mark_resolved', { resolutionNote: '  ' }),
    batch('mark_resolved', { resolutionNote: 'Done.' }),
  ]) {
    const qa = await fixture()
    const result = await qa.post(value)
    assert.equal(result.status, 400)
    assert.deepEqual(qa.rpcCalls, [])
    assert.deepEqual(qa.db.writes, [])
  }
})

for (const [action, status] of [['mark_waiting_on_client', 'waiting_on_client'], ['mark_resolved', 'resolved']]) {
  test(`${action} uses staff set_status with the current revision and no direct ticket write`, async () => {
    const qa = await fixture()
    const result = await qa.post(batch(action, { actorId: 'forged-actor', expectedRevision: 999, organizationId: 'forged-org' }))
    assert.equal(result.status, 200)
    assert.equal(result.body.success, true)
    assert.equal(result.body.updatedCount, 1)
    assert.equal(qa.effects.length, 1)
    assert.equal(qa.effects[0].p_actor_id, 'qa-user')
    assert.deepEqual(qa.effects[0].p_payload, { conversationId: ids.conversation, action: 'set_status', status, resolutionNote: action === 'mark_resolved' ? note : null, expectedRevision: 7 })
    assert.equal(qa.effects[0].p_request_id, batchTicketRequestId(ids.batch, ids.ticket))
    assert.deepEqual(qa.db.writes, [])
    assert.deepEqual(qa.calls, [])
  })
}

test('a lost committed status response replays the original request and original revision exactly once', async () => {
  const qa = await fixture()
  qa.fault.loseAfterCommit = true
  const failed = await qa.post(batch())
  assert.equal(failed.body.success, false)
  assert.equal(failed.body.updatedCount, 0)
  assert.equal(failed.body.results[0].retryable, true)
  assert.doesNotMatch(JSON.stringify(failed), /private database/)
  const retry = await qa.post(batch())
  assert.equal(retry.body.success, true)
  assert.equal(retry.body.results[0].replayed, true)
  assert.equal(qa.effects.length, 1)
  const calls = qa.rpcCalls.filter((call) => call.name === 'support_action')
  assert.deepEqual(calls[0].args, calls[1].args)
  assert.equal(calls[1].args.p_payload.expectedRevision, 7)
  assert.equal(qa.snapshots.get(ids.ticket).conversation.revision, 8)
})

test('reusing a batch key with changed resolution evidence cannot perform another action', async () => {
  const qa = await fixture()
  await qa.post(batch())
  const changed = await qa.post(batch('mark_resolved', { resolutionNote: 'Different evidence that was not in the initial request.' }))
  assert.equal(changed.body.success, false)
  assert.equal(changed.body.results[0].code, 'request_conflict')
  assert.equal(qa.effects.length, 1)
  assert.equal(qa.rpcCalls.filter((call) => call.name === 'support_action').length, 1)
})

test('batch target identities are stable, distinct and partial failures do not overcount success', async () => {
  assert.match(batchTicketRequestId(ids.batch, ids.ticket), /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(batchTicketRequestId(ids.batch, ids.ticket), batchTicketRequestId(ids.batch, ids.second))
  const qa = await fixture()
  qa.fault.denyTicket = ids.second
  const result = await qa.post(batch('mark_resolved', { ticketIds: [ids.ticket, ids.second] }))
  assert.equal(result.body.success, false)
  assert.equal(result.body.updatedCount, 1)
  assert.equal(result.body.failedCount, 1)
  assert.equal(result.body.results[1].code, 'forbidden')
  assert.doesNotMatch(JSON.stringify(result), /private database/)
  assert.equal(qa.effects.length, 1)
})

test('an incorrect action receipt cannot be reported as confirmed success', async () => {
  const qa = await fixture()
  qa.fault.corruptReceipt = true
  const result = await qa.post(batch())
  assert.equal(result.body.success, false)
  assert.equal(result.body.updatedCount, 0)
  assert.equal(result.body.results[0].retryable, true)
})

for (const status of ['open', 'in_progress', 'waiting_on_client']) {
  test(`batch publication refuses ${status} tickets without knowledge or status effects`, async () => {
    const qa = await fixture({ status })
    const result = await qa.post(batch('publish_existing_kb'))
    assert.equal(result.body.updatedCount, 0)
    assert.equal(result.body.results[0].code, 'terminal_ticket_required')
    assert.deepEqual(qa.db.writes, [])
    assert.deepEqual(qa.rpcCalls, [])
    assert.deepEqual(qa.calls, [])
  })
}

test('terminal knowledge publication updates the article and draft while preserving the ticket', async () => {
  const qa = await fixture({ status: 'closed' })
  const first = await qa.post(batch('publish_existing_kb'))
  assert.equal(first.body.success, true)
  assert.equal(qa.db.tables.kb_sop_drafts[0].status, 'published')
  const second = await qa.post(batch('publish_existing_kb'))
  assert.equal(second.body.success, true)
  assert.equal(qa.db.tables.kb_articles.length, 1)
  assert.equal(qa.db.tables.tickets[0].status, 'closed')
  assert.equal(qa.db.writes.some((write) => write.table === 'tickets'), false)
  assert.deepEqual(qa.rpcCalls, [])
})

test('an empty completed-step record cannot be published as resolved knowledge', async () => {
  const qa = await fixture({ status: 'resolved', draft: { ...knowledge, steps_taken: [] } })
  const result = await qa.post(batch('publish_existing_kb'))
  assert.equal(result.body.results[0].code, 'knowledge_evidence_required')
  assert.deepEqual(qa.db.writes, [])
})

for (const table of ['kb_articles', 'kb_sop_drafts']) {
  test(`a ${table} persistence failure is not counted as completed publication`, async () => {
    const qa = await fixture({ status: 'resolved' })
    qa.db.failNext(table, table === 'kb_articles' ? 'insert' : 'update')
    const result = await qa.post(batch('publish_existing_kb'))
    assert.equal(result.body.success, false)
    assert.equal(result.body.updatedCount, 0)
    assert.equal(result.body.failedCount, 1)
    assert.equal(qa.db.tables.tickets[0].status, 'resolved')
    if (table === 'kb_sop_drafts') {
      assert.equal(qa.db.tables.kb_articles.length, 1)
      assert.equal(qa.db.tables.kb_sop_drafts[0].status, 'draft')
      assert.match(result.body.results[0].reason, /article was published/)
    }
  })
}
