import test from 'node:test'
import assert from 'node:assert/strict'
import { processClaimedJob, drainSupportJobs } from '../lib/support/worker.js'
import { bindingEligibility, modelContext } from '../lib/support/context.js'
import { affirmativeRestoreRequest, containsUnsupportedActionClaim, validateDecision } from '../lib/support/decision.js'

const ids = { job: '659b2f9b-df16-48ad-9cd5-61ae3bd6906a', org: '97e661f8-0673-4a16-b64c-7f987943d191', conversation: '9c8fd3ea-0044-4c9c-8f7b-65b96d01adf7', device: 'bd9e9056-bcd1-4095-90ec-1cd676e48c6a', binding: '59b026f0-318b-443b-9b97-dcd46284b2b2', actor: '1287ba54-1a2f-44d6-bccd-93a89b872be0' }
const now = () => Date.parse('2026-12-02T12:00:00Z')
function fixture({ ticket = false, message = 'Please help with my email.', binding = false, attempt = 1, status = 'open' } = {}) {
  let job = { id: ids.job, organization_id: ids.org, conversation_id: ids.conversation, lease_owner: 'worker-a', lease_fence: 1, attempts: attempt, checkpoint: {} }
  const context = {
    job, conversation: { id: ids.conversation, organization_id: ids.org, control_mode: 'ai', title: 'Email' },
    organization: { id: ids.org, name: 'QA', client_status: 'lead', support_ready: false },
    ticket: ticket ? { id: 'real-ticket', ticket_number: 25, description: message, status } : null,
    source: { id: 'message', sender_id: ids.actor, body: message }, history: [], orders: [],
    devices: [{ id: ids.device, name: 'QA device' }],
    bindings: binding ? [{ id: ids.binding, organization_id: ids.org, device_id: ids.device, pc_device_id: 'provider-private', scope_kind: 'operator', scope_evidence: 'Authorized internal managed configuration restoration fixture.', approved_by: ids.actor, approved_runbooks: ['managed_file_restore', 'health_diagnostics'], runbook_config: { managed_file_restore: { path: '/private/config', expectedContent: 'secret fixture bytes' } }, expires_at: '2026-12-03T12:00:00Z' }] : [],
  }
  const finishes = [], checkpoints = [], promotions = []
  const store = {
    async context(j) { context.job = j; return context },
    async checkpoint(j, phase, checkpoint = {}) { checkpoints.push({ phase, checkpoint }); job = { ...j, checkpoint: { ...j.checkpoint, ...checkpoint }, ...(checkpoint.selectedDeviceId ? { device_id: checkpoint.selectedDeviceId } : {}) }; return job },
    async promote(j, decision) { promotions.push(decision); context.ticket = { id: 'real-ticket', ticket_number: 25, description: message, status: 'open' }; job = { ...j, ticket_id: 'real-ticket' }; return { job } },
    async finish(j, value) { finishes.push({ job: j, ...value }); return { ...j, state: value.state } },
    operations: {},
  }
  const decision = { intent: 'support_request', title: 'Email disconnected', category: 'email_collaboration', priority: 'medium', reply: 'What error do you see in Outlook?', needsCustomerReply: true, runbookId: 'none', deviceId: null }
  return { job, context, store, finishes, checkpoints, promotions, decision }
}
async function run(f, overrides = {}) { return processClaimedJob(f.job, { store: f.store, decide: async () => ({ decision: f.decision, model: 'gpt-6.2-sol' }), now, logger: { error() {} }, ...overrides }) }

test('a clear problem promotes the saved conversation before follow-up without an activation intake gate', async () => {
  const f = fixture(); await run(f)
  assert.equal(f.promotions.length, 1)
  assert.equal(f.finishes[0].state, 'waiting_customer')
  assert.equal(f.finishes[0].ticketStatus, 'waiting_on_client')
  assert.equal(f.finishes[0].job.ticket_id, 'real-ticket')
})

test('ordinary question creates no ticket and cannot use a device runbook', async () => {
  const f = fixture(); f.decision.intent = 'question'; f.decision.needsCustomerReply = false
  await run(f, { execute: async () => assert.fail('no device effect') })
  assert.equal(f.promotions.length, 0)
  assert.equal(f.finishes[0].state, 'succeeded')
})

test('the worker checkpoint prevents another paid intent request after a process restart', async () => {
  const f = fixture({ ticket: true }); f.job.checkpoint = { decision: f.decision }
  await run(f, { decide: async () => assert.fail('saved decision must be reused') })
  assert.equal(f.finishes[0].state, 'waiting_customer')
})

test('a stale lease cannot publish or resubmit its work', async () => {
  const f = fixture(); f.store.checkpoint = async () => { throw Object.assign(new Error('support_stale_lease'), { code: '40001' }) }
  const result = await run(f, { decide: async () => assert.fail('lost authority') })
  assert.equal(result.outcome, 'control_changed'); assert.equal(f.finishes.length, 0); assert.equal(f.promotions.length, 0)
})

test('terminal PT409 support conflicts preserve the former stop behavior without publishing or scheduling another effect', async () => {
  const messages = ['support_revision_conflict', 'support_human_owned', 'support_stale_lease',
    'support_target_immutable', 'support_request_incomplete', 'support_operation_terminal',
    'support_operation_already_dispatched', 'support_uncertain_effect_requires_reconciliation',
    'support_reconciliation_terminal_conflict']
  for (const message of messages) {
    const f = fixture()
    f.store.checkpoint = async () => { throw Object.assign(new Error(message), { code: 'PT409' }) }
    const result = await run(f, { decide: async () => assert.fail('state conflict must not spend another intent call'),
      execute: async () => assert.fail('state conflict must not dispatch another device effect') })
    assert.equal(result.outcome, 'control_changed', message)
    assert.equal(f.finishes.length, 0, message)
    assert.equal(f.promotions.length, 0, message)
  }
})

test('real engine serialization failures retain existing behavior while unrelated PT409 errors are not treated as authority changes', async () => {
  const engine = fixture()
  engine.store.checkpoint = async () => { throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' }) }
  assert.equal((await run(engine)).outcome, 'control_changed')
  assert.equal(engine.finishes.length, 0)
  for (const message of ['unrelated_provider_failure', 'support_operation_terminal extra-private-text']) {
    const unknown = fixture()
    unknown.store.checkpoint = async () => { throw Object.assign(new Error(message), { code: 'PT409' }) }
    assert.equal((await run(unknown)).outcome, 'retry_scheduled')
    assert.equal(unknown.finishes.length, 1)
    assert.doesNotMatch(JSON.stringify(unknown.finishes), /extra-private-text|unrelated_provider_failure/)
  }
})

test('human request hands off saved work without any endpoint call', async () => {
  const f = fixture(); f.decision.intent = 'request_human'
  await run(f, { execute: async () => assert.fail('handoff cannot execute') })
  assert.equal(f.finishes[0].state, 'human_owned')
  assert.equal(f.finishes[0].result.publicSender, 'system')
  assert.match(f.finishes[0].publicMessage, /already in progress/)
})

test('command completion without independent verification never resolves', async () => {
  const f = fixture({ ticket: true, binding: true, message: 'Please restore the approved managed configuration.' })
  f.decision.runbookId = 'managed_file_restore'
  await run(f, { getPc: () => ({}), execute: async () => ({ status: 'failed', resolved: false, code: 'FILE_POSTCONDITION_FAILED', customerSummary: 'The expected outcome was not verified.', evidence: { commandExit: 0 } }) })
  assert.equal(f.finishes[0].state, 'human_owned')
  assert.notEqual(f.finishes[0].ticketStatus, 'resolved')
  assert.equal(f.finishes[0].result.verified, false)
})

test('independent verified managed configuration outcome resolves only the bounded request', async () => {
  const f = fixture({ ticket: true, binding: true, message: 'Please restore the approved managed configuration.' }); f.decision.runbookId = 'managed_file_restore'
  await run(f, { getPc: () => ({}), execute: async ({ job, binding }) => {
    assert.equal(job.device_id, binding.device_id)
    return { status: 'verified', resolved: true, code: 'MANAGED_FILE_RESTORED', customerSummary: 'The exact managed configuration was restored and independently checked.', evidence: { verification: { matched: true } } }
  } })
  assert.equal(f.finishes[0].ticketStatus, 'resolved')
  assert.match(f.finishes[0].publicMessage, /original application issue continues/)
})

test('uncertain dispatch schedules receipt recovery without falsely resolving or creating a new job', async () => {
  const f = fixture({ ticket: true, binding: true, message: 'Please restore the approved managed configuration.' }); f.decision.runbookId = 'managed_file_restore'
  await run(f, { getPc: () => ({}), execute: async () => ({ status: 'pending', resolved: false, code: 'PC_EFFECT_UNKNOWN', customerSummary: 'Checking original receipt.', evidence: { requestId: 'same-request' } }) })
  assert.equal(f.finishes[0].state, 'queued'); assert.equal(f.finishes[0].ticketStatus, null)
  assert.equal(f.finishes[0].result.retryAfterSeconds, 30)
  assert.equal(f.promotions.length, 0)
})

test('thanks on a resolved ticket remains resolved; explicit customer confirmation is attributed', async () => {
  const f = fixture({ ticket: true, status: 'resolved', message: 'Thanks!' }); f.decision.intent = 'follow_up'; f.decision.needsCustomerReply = false
  await run(f)
  assert.equal(f.finishes[0].ticketStatus, null)
  const g = fixture({ ticket: true, message: 'It works now!' }); g.decision.intent = 'confirm_working'
  await run(g)
  assert.equal(g.finishes[0].ticketStatus, 'resolved'); assert.equal(g.finishes[0].result.resolutionSource, 'customer')
})

test('repeated model outage preserves intake and stops paid retries at the bounded limit', async () => {
  for (const attempt of [1, 3]) {
    const f = fixture({ ticket: true, attempt })
    await run(f, { decide: async () => { throw Object.assign(new Error('Provider failure with private text'), { code: 'ai_capacity' }) } })
    assert.equal(f.finishes[0].state, attempt === 1 ? 'queued' : 'human_owned')
    assert.doesNotMatch(JSON.stringify(f.finishes), /private text/)
  }
})

test('scope, provider configuration and selected target failures produce zero remote effects', async () => {
  const f = fixture({ ticket: true, binding: true }); f.decision.runbookId = 'health_diagnostics'; f.context.organization.client_status = 'paused'
  await run(f, { getPc: () => assert.fail('paused scope must not create bridge') })
  assert.equal(f.finishes[0].state, 'human_owned')
  const g = fixture({ ticket: true, binding: true }); g.decision.runbookId = 'health_diagnostics'; g.context.conversation.selected_device_id = 'different-device'
  await run(g, { getPc: () => assert.fail('wrong selected target') })
  assert.equal(g.finishes[0].state, 'human_owned')
})

test('model sees bounded scope and device labels but not provider identifiers or managed file secrets', () => {
  const f = fixture({ binding: true }); const view = JSON.stringify(modelContext(f.context, now()))
  assert.doesNotMatch(view, /provider-private|secret fixture bytes|\/private\/config/)
  assert.match(view, /managed_file_restore/)
  assert.equal(bindingEligibility({ ...f.context.bindings[0], organization_id: 'other' }, f.context, now()).allowed, false)
})

test('model action claims, arbitrary targets and unrelated file restoration requests are refused', () => {
  const f = fixture({ binding: true })
  assert.throws(() => validateDecision({ ...f.decision, reply: 'I have fixed your computer.' }, f.context), /Unsupported/)
  assert.throws(() => validateDecision({ ...f.decision, deviceId: 'invented' }, f.context), /Invalid/)
  assert.equal(validateDecision({ ...f.decision, runbookId: 'managed_file_restore' }, f.context).runbookId, 'none')
})

test('drain respects claim ownership and stops when no durable job is ready', async () => {
  const f = fixture(); let claims = 0
  f.store.claim = async () => (++claims === 1 ? f.job : null)
  const result = await drainSupportJobs({ store: f.store, decide: async () => ({ decision: f.decision }), now, logger: { error() {} } })
  assert.equal(result.processed, 1); assert.equal(claims, 2)
})

test('negated, hypothetical and quoted restoration text cannot authorize a file write', () => {
  for (const text of [
    "Don't restore the managed configuration; just explain it.",
    'How would you restore the managed configuration?',
    'Example: Please restore the managed configuration.',
    '"Please restore the managed configuration" is a sentence in the document.',
    'Please restore the managed configuration, but not yet.',
    'Please restore the managed configuration only after I approve the change.',
    'Please restore the managed configuration tomorrow, not now.',
  ]) assert.equal(affirmativeRestoreRequest(text), false, text)
  for (const text of ['Please restore the approved managed configuration.', 'Can you restore the managed configuration?', '[QA] Please restore the managed configuration to its approved contents.']) assert.equal(affirmativeRestoreRequest(text), true, text)
})

test('passive and terse completion claims cannot be published as unverified AI replies', () => {
  for (const reply of ['The managed configuration has been restored.', 'Password reset completed.', 'The service was restarted successfully.', 'Your email now works.', 'Your computer is fixed.', 'Configuration restored.', 'Your settings are back to normal.']) assert.equal(containsUnsupportedActionClaim(reply), true, reply)
  assert.equal(containsUnsupportedActionClaim('What error do you see when opening Outlook?'), false)
})

test('Still broken and Return to AI actions override stale confirmation or handoff text', async () => {
  const f = fixture({ ticket: true, status: 'open', message: 'It works now!' })
  f.job.checkpoint.triggerAction = 'still_broken'; f.context.triggerAction = 'still_broken'
  f.decision.intent = 'confirm_working'; f.decision.needsCustomerReply = true
  await run(f)
  assert.notEqual(f.finishes[0].ticketStatus, 'resolved')
  assert.equal(f.finishes[0].result.intent, 'still_broken')
  const g = fixture({ ticket: true, message: 'Please transfer me to a human.' })
  g.job.checkpoint.triggerAction = 'return_to_ai'; g.context.triggerAction = 'return_to_ai'
  g.decision.intent = 'request_human'
  await run(g)
  assert.equal(g.finishes[0].result.intent, 'support_request')
  assert.notEqual(g.finishes[0].result.code, 'human_requested')
})


test('a fifth-attempt uncertain effect hands off with its original evidence and no promised retry', async () => {
  const f = fixture({ ticket: true, binding: true, attempt: 5, message: 'Please restore the approved managed configuration.' })
  f.decision.runbookId = 'managed_file_restore'
  let executions = 0
  const result = await run(f, { getPc: () => ({}), execute: async () => {
    executions++
    return { status: 'pending', resolved: false, code: 'PC_EFFECT_UNKNOWN', customerSummary: 'Checking original receipt.', evidence: { requestId: 'saved-request', operationId: 'saved-operation' } }
  } })
  assert.equal(executions, 1)
  assert.equal(result.outcome, 'human_owned')
  assert.equal(result.code, 'PC_EFFECT_UNKNOWN')
  assert.equal(f.finishes.length, 1)
  const saved = f.finishes[0]
  assert.equal(saved.state, 'human_owned')
  assert.equal(saved.result.verified, false)
  assert.equal(saved.result.retryLimitReached, true)
  assert.deepEqual(saved.result.evidence, { requestId: 'saved-request', operationId: 'saved-operation' })
  assert.equal(saved.result.retryAfterSeconds, undefined)
  assert.equal(saved.ticketStatus, null)
  assert.equal(saved.publicMessage, saved.result.customerSummary)
  assert.match(saved.publicMessage, /human support queue/)
  assert.match(saved.publicMessage, /already in progress still needs its result checked/)
  assert.doesNotMatch(saved.publicMessage, /queued|retry shortly|will retry/i)
  assert.equal(f.checkpoints.some(checkpoint => checkpoint.phase === 'waiting_device'), false)
  assert.equal(f.promotions.length, 0)
})

test('offline or busy devices on the last allowed attempt explicitly hand off instead of advertising another retry', async t => {
  for (const code of ['DEVICE_OFFLINE', 'DEVICE_BUSY']) await t.test(code, async () => {
    const f = fixture({ ticket: true, binding: true, attempt: 5, status: 'resolved', message: 'Please restore the approved managed configuration.' })
    f.decision.runbookId = 'managed_file_restore'
    const result = await run(f, { getPc: () => ({}), execute: async () => ({ status: 'blocked', resolved: false, code, customerSummary: 'The selected computer is unavailable.', evidence: {} }) })
    assert.equal(result.outcome, 'human_owned')
    assert.equal(f.finishes[0].state, 'human_owned')
    assert.equal(f.finishes[0].ticketStatus, 'open')
    assert.equal(f.finishes[0].result.retryLimitReached, true)
    assert.equal(f.finishes[0].result.retryAfterSeconds, undefined)
    assert.match(f.finishes[0].publicMessage, /human support queue/)
  })
})

test('the reported finish outcome comes from the persisted job state', async () => {
  const f = fixture({ ticket: true, binding: true, attempt: 4, message: 'Please restore the approved managed configuration.' })
  f.decision.runbookId = 'managed_file_restore'
  const finish = f.store.finish
  f.store.finish = async (job, value) => {
    const saved = await finish(job, value)
    return { ...saved, state: 'human_owned', result: { code: 'persisted_retry_limit' } }
  }
  const result = await run(f, { getPc: () => ({}), execute: async () => ({ status: 'pending', resolved: false, code: 'PC_EFFECT_UNKNOWN', customerSummary: 'Checking original receipt.', evidence: {} }) })
  assert.equal(f.finishes[0].state, 'queued')
  assert.equal(result.outcome, 'human_owned')
  assert.equal(result.code, 'persisted_retry_limit')
})

test('the failure path also reports a persisted handoff instead of an unconfirmed retry', async () => {
  const f = fixture({ ticket: true, attempt: 1 })
  const finish = f.store.finish
  f.store.finish = async (job, value) => {
    const saved = await finish(job, value)
    return { ...saved, state: 'human_owned', result: { code: 'persisted_retry_limit' } }
  }
  const result = await run(f, { decide: async () => { throw Object.assign(new Error('provider unavailable'), { code: 'ai_capacity' }) } })
  assert.equal(f.finishes[0].state, 'queued')
  assert.equal(result.outcome, 'human_owned')
  assert.equal(result.code, 'persisted_retry_limit')
})

test('a verified recovery may still finish successfully on the last allowed attempt', async () => {
  const f = fixture({ ticket: true, binding: true, attempt: 5, message: 'Please restore the approved managed configuration.' })
  f.decision.runbookId = 'managed_file_restore'
  const result = await run(f, { getPc: () => ({}), execute: async () => ({ status: 'verified', resolved: true, code: 'MANAGED_FILE_ALREADY_CORRECT', customerSummary: 'Fresh checks verified the approved contents.', evidence: { verification: { matched: true } } }) })
  assert.equal(result.outcome, 'succeeded')
  assert.equal(f.finishes[0].ticketStatus, 'resolved')
  assert.equal(f.finishes[0].result.verified, true)
  assert.equal(f.finishes[0].result.retryLimitReached, undefined)
})
