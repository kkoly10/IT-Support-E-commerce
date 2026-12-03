import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createClientActivationHandlers } from '../lib/client-activation-api.js'
import { discoveryRevision } from '../lib/service-request.js'
import { checksFor, createWrittenOffer } from '../lib/client-activation.js'

const now = '2026-10-30T12:00:00.000Z'
const orgId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const adminId = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const ownerId = 'cccccccc-cccc-4ccc-cccc-cccccccccccc'
const otherId = 'dddddddd-dddd-4ddd-dddd-dddddddddddd'
const otherOrgId = 'eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee'

function database(seed = {}) {
  const tables = {
    organizations: [{
      id: orgId, name: 'Example Client', client_status: 'lead', plan: 'pending',
      discovery_profile: { service_selection: { service: 'managed', users: 1 } },
    }, ...seed.organizations || []],
    service_orders: [],
    service_order_requests: [],
    profiles: [
      { id: ownerId, organization_id: orgId, role: 'client', full_name: 'Alex Owner', email: 'owner@example.com' },
      { id: otherId, organization_id: orgId, role: 'client', full_name: 'Other Member', email: 'another@example.com' },
    ],
    organization_contacts: [
      { organization_id: orgId, email: 'owner@example.com', is_primary_contact: true },
    ],
  }
  let fail = null
  const db = {
    tables,
    rpcCalls: [],
    queries: [],
    onRpc: null,
    loseNextPublishResponse: false,
    async rpc(name, args) {
      db.rpcCalls.push({ name, args: structuredClone(args) })
      if (db.onRpc) return db.onRpc(name, args)
      if (name !== 'service_order_publish') throw new Error('Test must provide an explicit RPC result')
      if (tables.service_orders.some(o => ['offered', 'accepted', 'onboarding', 'active'].includes(o.status))) {
        return { data: null, error: { message: 'activation_current_order_exists' } }
      }
      const order = { id: 'ffffffff-ffff-4fff-ffff-ffffffffffff', ...structuredClone(args.p_offer),
        organization_id: args.p_organization, offered_by: args.p_actor,
        offered_at: now, quote_valid_until: '2026-11-29T12:00:00.000Z', status: 'offered', revision: 0,
        terms_hash: 'a'.repeat(64), offer_hash: 'b'.repeat(64), check_evidence: {},
        is_internal_test: Boolean(tables.organizations[0].is_internal_test),
        source_selection: { service: args.p_offer.service_key, users: args.p_offer.supported_users,
          request_context: structuredClone(args.p_expected_discovery) } }
      const result = { accepted: true, requestId: args.p_request, order: structuredClone(order) }
      tables.service_orders.push(order)
      tables.service_order_requests.push({ id: args.p_request, actor_id: args.p_actor,
        organization_id: args.p_organization, order_id: order.id, action: 'offer',
        client_payload: structuredClone(args.p_client_payload), result })
      if (db.loseNextPublishResponse) { db.loseNextPublishResponse = false; throw new Error('Lost transport response after commit') }
      return { data: result, error: null }
    },
    failNext(table, action) { fail = { table, action } },
    from(table) {
      let action = 'select', payload, single = false, limit = Infinity, sorting = null
      const filters = []
      const q = {
        select() { return q },
        eq(field, value) { filters.push((row) => row[field] === value); return q },
        order(field, { ascending = true } = {}) { sorting = { field, ascending }; return q },
        limit(n) { limit = n; return q },
        single() { single = true; return q },
        maybeSingle() { single = true; return q },
        insert(values) { action = 'insert'; payload = values; return q },
        update(values) { action = 'update'; payload = values; return q },
        then(resolve, reject) {
          db.queries.push({ table, action, payload: structuredClone(payload) })
          if (fail?.table === table && fail?.action === action) {
            fail = null
            return Promise.resolve({ data: null, error: { code: 'TEST_FAIL' } }).then(resolve, reject)
          }
          let rows = (tables[table] || []).filter((row) => filters.every((fn) => fn(row)))
          if (sorting) rows.sort((a,b) => {
            const delta = String(a[sorting.field]).localeCompare(String(b[sorting.field]))
            return sorting.ascending ? delta : -delta
          })
          rows = rows.slice(0, limit)
          if (action === 'insert') {
            const created = { id: 'ffffffff-ffff-4fff-ffff-ffffffffffff', ...structuredClone(payload) }
            tables[table].push(created); rows = [created]
          }
          if (action === 'update') {
            for (const row of rows) Object.assign(row, structuredClone(payload))
          }
          return Promise.resolve({ data: structuredClone(single ? rows[0] || null : rows), error: null }).then(resolve, reject)
        },
      }
      return q
    },
  }
  return db
}
const authFor = (db, role = 'client', userId = ownerId, email = 'owner@example.com', organizationId = orgId) => async () => ({
  service: db,
  user: { id: userId, email, email_confirmed_at: now },
  profile: { id: userId, role, email, is_primary_contact: true, organization_id: organizationId },
})
function handlers(db, role, userId, email, organizationId) {
  return createClientActivationHandlers({ requireUser: authFor(db, role, userId, email, organizationId), now: () => now })
}
function request(payload) {
  return new Request('https://kocreit.com/api/client-activation', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://kocreit.com' },
    body: JSON.stringify(payload),
  })
}
function offerPayload(db) {
  return {
    action: 'offer', organizationId: orgId, requestId: randomUUID(),
    expectedRequestRevision: discoveryRevision(db.tables.organizations[0].discovery_profile),
    authorizedSignerUserId: ownerId,
    scopeSummary: 'Covered Windows laptop patching, remote helpdesk and agreed account administration.',
    monthlyCents: 22900, setupCents: 49900, oneTimeCents: null,
    termsText: 'This written offer covers only the stated service and price. Acceptance activates the account; payment and technical setup remain separate.',
  }
}
function seedManual(db) {
  const order = { id: 'ffffffff-ffff-4fff-ffff-ffffffffffff', organization_id: orgId,
    ...createWrittenOffer(db.tables.organizations[0].discovery_profile.service_selection, offerPayload(db), adminId, now) }
  db.tables.service_orders.push(order)
  return order
}

test('client cannot publish an offer or target a different customer organization', async () => {
  const db = database()
  const client = handlers(db)
  assert.equal((await client.POST(request(offerPayload(db)))).status, 403)
  assert.equal((await client.GET(new Request('https://kocreit.com/api/client-activation?organizationId=' + otherOrgId))).status, 403)
  assert.equal(db.tables.service_orders.length, 0)
})

test('admin offer binds the latest saved request and protects against stale customer changes', async () => {
  const db = database()
  const admin = handlers(db, 'admin', adminId, 'admin@kocreit.com', orgId)
  const stale = offerPayload(db)
  db.tables.organizations[0].discovery_profile.notes = 'New client information'
  assert.equal((await admin.POST(request(stale))).status, 409)
  assert.equal(db.tables.service_orders.length, 0)
  const response = await admin.POST(request(offerPayload(db)))
  assert.equal(response.status, 201)
  const result = await response.json()
  assert.equal(result.order.monthly_cents, 22900)
  assert.equal(result.order.supported_users, 1)
  assert.equal(result.order.status, 'offered')
  assert.equal(result.order.activation_mode, 'acceptance')
  assert.equal(db.tables.organizations[0].client_status, 'lead')
  assert.equal((await admin.POST(request(offerPayload(db)))).status, 409)
})

test('client acceptance requires Kocre-designated signer identity; editable primary contacts confer no authority', async () => {
  const db = database()
  const admin = handlers(db, 'admin', adminId, 'admin@kocreit.com', orgId)
  const orderId = seedManual(db).id
  const accept = { action: 'accept', orderId, expectedRevision: 0, acknowledged: true, acceptedName: 'Alex Owner' }
  // A member may currently modify the contact matrix. Such self-promotion
  // must never allow a quote to be accepted because the signer is bound
  // to an immutable Kocre-issued service order.
  db.tables.organization_contacts[0].is_primary_contact = false
  db.tables.organization_contacts.push({ organization_id: orgId, email: 'another@example.com', is_primary_contact: true })
  const notPrimary = handlers(db, 'client', otherId, 'another@example.com', orgId)
  assert.equal((await notPrimary.POST(request(accept))).status, 403)
  assert.equal(db.tables.service_orders[0].status, 'offered')
  const owner = handlers(db)
  const response = await owner.POST(request(accept))
  assert.equal(response.status, 200)
  assert.equal(db.tables.service_orders[0].status, 'accepted')
  assert.equal(db.tables.service_orders[0].accepted_by, ownerId)
  assert.equal(db.tables.organizations[0].client_status, 'lead')
})

test('onboarding organization sync is retryable without accepting or publishing a second order', async () => {
  const db = database()
  const admin = handlers(db, 'admin', adminId, 'admin@kocreit.com', orgId)
  const owner = handlers(db)
  const id = seedManual(db).id
  const state = () => db.tables.service_orders[0]
  const act = (action) => admin.POST(request({ action, organizationId: orgId, orderId: id, expectedRevision: state().revision }))
  assert.equal((await owner.POST(request({ action: 'accept', orderId: id, expectedRevision: 0, acknowledged: true, acceptedName: 'Alex Owner' }))).status, 200)
  db.failNext('organizations', 'update')
  assert.equal((await act('begin_onboarding')).status, 503)
  assert.equal(state().status, 'onboarding')
  assert.equal(db.tables.organizations[0].client_status, 'lead')
  assert.equal((await act('begin_onboarding')).status, 200)
  assert.equal(db.tables.organizations[0].client_status, 'onboarding')
  assert.equal(state().revision, 2)
})

test('server refuses activation until quote accepted, verified evidence and tier-specific checks all exist', async () => {
  const db = database()
  const admin = handlers(db, 'admin', adminId, 'admin@kocreit.com', orgId)
  const owner = handlers(db)
  const id = seedManual(db).id
  const current = () => db.tables.service_orders[0]
  const act = (name, extra={}) => admin.POST(request({ action: name, organizationId: orgId, orderId: id, expectedRevision: current().revision, ...extra }))
  assert.equal((await act('activate')).status, 409)
  assert.equal((await owner.POST(request({ action: 'accept', orderId: id, expectedRevision: current().revision, acknowledged: true, acceptedName: 'Alex Owner' }))).status, 200)
  assert.equal((await act('begin_onboarding')).status, 200)
  assert.equal(db.tables.organizations[0].client_status, 'onboarding')
  assert.equal((await act('activate')).status, 409)
  assert.equal((await act('record_agreement', { reference: 'signed-contract-123', attested: true })).status, 200)
  assert.equal((await act('record_payment', { reference: 'paid-invoice-123', attested: true })).status, 200)
  for (const [checkKey] of checksFor('managed')) {
    assert.equal((await act('verify_check', { checkKey, evidence: 'actual-check-' + checkKey })).status, 200)
  }
  assert.equal((await act('activate')).status, 200)
  assert.equal(current().status, 'active')
  assert.equal(db.tables.organizations[0].client_status, 'active')
  assert.equal(db.tables.organizations[0].plan, 'managed')
  assert.equal(db.tables.organizations[0].payment_status, 'active')
})

test('if account sync fails after activation, authenticated retry repairs it without a second activation', async () => {
  const db = database()
  const admin = handlers(db, 'admin', adminId, 'admin@kocreit.com', orgId)
  const owner = handlers(db)
  const id = seedManual(db).id
  const current = () => db.tables.service_orders[0]
  const act = (action, extra={}) => admin.POST(request({ action, organizationId: orgId, orderId: id, expectedRevision: current().revision, ...extra }))
  await owner.POST(request({ action: 'accept', orderId: id, expectedRevision: 0, acknowledged: true, acceptedName: 'Alex Owner' }))
  await act('begin_onboarding')
  await act('record_agreement', { reference: 'executed-msa-123', attested: true })
  await act('record_payment', { reference: 'paid-invoice-123', attested: true })
  for (const [checkKey] of checksFor('managed')) await act('verify_check', { checkKey, evidence: 'verified-' + checkKey })
  db.failNext('organizations', 'update')
  assert.equal((await act('activate')).status, 503)
  assert.equal(current().status, 'active')
  assert.equal(db.tables.organizations[0].client_status, 'onboarding')
  assert.equal((await act('activate')).status, 200)
  assert.equal(db.tables.organizations[0].client_status, 'active')
})

async function publish(db, extra = {}, role = 'admin') {
  const payload = { ...offerPayload(db), ...extra }
  const response = await handlers(db, role, adminId, 'admin@kocreit.com').POST(request(payload))
  assert.equal(response.status, 201)
  return { payload, ...(await response.json()) }
}
function acceptance(order, extra = {}) {
  return { action: 'accept', orderId: order.id, expectedRevision: order.revision,
    requestId: randomUUID(), acknowledged: true, acceptedName: 'Alex Owner',
    termsVersion: order.terms_version, termsHash: order.terms_hash, offerHash: order.offer_hash, ...extra }
}
function activeReceipt(order, payload) {
  return { accepted: true, requestId: payload.requestId,
    order: { ...order, revision: order.revision + 1, status: 'active', accepted_at: now,
      accepted_by: ownerId, accepted_name: 'Alex Owner', activated_at: now, activated_by: ownerId,
      onboarding_started_at: now, onboarding_started_by: ownerId } }
}

test('goals-only signup can receive an admin-selected scoped offer with immutable request context', async () => {
  const db = database()
  db.tables.organizations[0].discovery_profile = { desired_goals: 'Secure our computers and shared documents.', desired_goals_updated_by: ownerId }
  const result = await publish(db, { service: 'managed', users: 2, monthlyCents: 32800 })
  assert.equal(result.order.supported_users, 2)
  assert.equal(result.order.monthly_cents, 32800)
  const args = db.rpcCalls[0].args
  assert.deepEqual(args.p_expected_discovery, db.tables.organizations[0].discovery_profile)
  assert.deepEqual(args.p_client_payload, result.payload)
  assert.equal(args.p_actor, adminId)
  assert.equal(args.p_offer.activation_mode, 'acceptance')
  assert.equal(args.p_offer.terms_version, 'offer-terms-v1')
  assert.equal(args.p_offer.offered_at, undefined)
  assert.equal(args.p_offer.quote_valid_until, undefined)
  assert.equal(args.p_offer.is_internal_test, undefined)
  assert.equal(args.p_offer.source_selection, undefined)
  assert.equal(db.queries.some(q => q.action === 'insert'), false)
})

test('new publication requires exact terms, signer, stable UUID and valid explicit user count', async () => {
  for (const patch of [{ requestId: undefined }, { termsText: undefined }, { termsText: 'too short' },
    { termsText: 'x'.repeat(20001) }, { service: 'managed', users: 0 }, { service: 'managed', users: '2' }]) {
    const db = database()
    const response = await handlers(db, 'admin', adminId).POST(request({ ...offerPayload(db), ...patch }))
    assert.equal(response.status, 400)
    assert.equal(db.rpcCalls.length, 0)
  }
  const db = database()
  assert.equal((await handlers(db, 'admin', adminId).POST(request({ ...offerPayload(db), authorizedSignerUserId: adminId }))).status, 403)
  assert.equal(db.rpcCalls.length, 0)
})

test('browser-controlled activation, billing and test flags cannot be smuggled into a published offer', async () => {
  for (const patch of [{ is_internal_test: true }, { isInternalTest: true }, { status: 'active' },
    { payment_status: 'active' }, { termsHash: 'a'.repeat(64) }, { offered_by: otherId }]) {
    const db = database()
    const response = await handlers(db, 'admin', adminId).POST(request({ ...offerPayload(db), ...patch }))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, 'activation_invalid_request')
    assert.equal(db.rpcCalls.length, 0)
  }
})

test('lost publication response recovers exact receipt despite later discovery and account changes', async () => {
  const db = database()
  db.loseNextPublishResponse = true
  const log = []
  const admin = createClientActivationHandlers({ requireUser: authFor(db, 'admin', adminId), now: () => now,
    logger: { error: (...args) => log.push(args) } })
  const payload = offerPayload(db)
  const uncertain = await admin.POST(request(payload))
  assert.equal(uncertain.status, 503)
  assert.equal((await uncertain.json()).code, 'activation_result_unknown')
  assert.equal(db.tables.service_orders.length, 1)
  db.tables.organizations[0].discovery_profile = { desired_goals: 'Changed after a lost response' }
  db.tables.organizations[0].client_status = 'paused'
  const retried = await admin.POST(request(payload))
  assert.equal(retried.status, 201)
  assert.equal((await retried.json()).requestId, payload.requestId)
  assert.equal(db.rpcCalls.length, 1)
  assert.equal(db.tables.organizations[0].client_status, 'paused')
  assert.deepEqual(log, [['Activation request failed.', { operation: 'post' }]])
})

test('publication request IDs cannot recover another actor, organization or modified payload', async () => {
  const db = database()
  const published = await publish(db)
  const admin = handlers(db, 'admin', adminId)
  assert.equal((await admin.POST(request({ ...published.payload, scopeSummary: 'A changed scope must have a distinct approval.' }))).status, 409)
  assert.equal((await handlers(db, 'admin', otherId).POST(request(published.payload))).status, 409)
  assert.equal((await admin.POST(request({ ...published.payload, organizationId: otherOrgId }))).status, 409)
  assert.equal(db.rpcCalls.length, 1)
  assert.equal(db.tables.service_orders.length, 1)
})

test('confirmed identity and current profile ID are mandatory before any activation read or RPC', async () => {
  for (const alter of [auth => { auth.user.email_confirmed_at = null },
    auth => { auth.profile.id = otherId }, auth => { auth.profile.role = 'agent' }]) {
    const db = database()
    const auth = await authFor(db)()
    alter(auth)
    const api = createClientActivationHandlers({ requireUser: async () => auth })
    assert.equal((await api.GET(new Request('https://kocreit.com/api/client-activation'))).status, 403)
    assert.equal((await api.POST(request(offerPayload(db)))).status, 403)
    assert.equal(db.queries.length, 0)
    assert.equal(db.rpcCalls.length, 0)
  }
})

test('new acceptance dispatches exact hashes and actual customer identity to one atomic RPC', async () => {
  const db = database()
  const { order } = await publish(db)
  const payload = acceptance(order)
  db.onRpc = async (name, args) => {
    assert.equal(name, 'service_order_action')
    assert.deepEqual(args, { p_actor: ownerId, p_request: payload.requestId, p_organization: orgId,
      p_order: order.id, p_expected_revision: 0, p_action: 'accept',
      p_payload: { acknowledged: true, acceptedName: 'Alex Owner', termsVersion: order.terms_version,
        termsHash: order.terms_hash, offerHash: order.offer_hash } })
    return { data: activeReceipt(order, payload), error: null }
  }
  const response = await handlers(db).POST(request(payload))
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.accepted, true)
  assert.equal(result.order.status, 'active')
  assert.equal(result.order.setup_ready, false)
  assert.ok(result.order.setup_blockers.includes('External payment receipt must be verified'))
  assert.equal(db.queries.some(q => q.action === 'update'), false)
  assert.equal(db.tables.organizations[0].payment_status, undefined)
})

test('new acceptance cannot be performed by admin, primary-contact self-promotion or another tenant', async () => {
  const db = database()
  const { order } = await publish(db)
  const payload = acceptance(order)
  assert.equal((await handlers(db, 'admin', adminId).POST(request({ ...payload, organizationId: orgId }))).status, 403)
  assert.equal((await handlers(db, 'client', otherId).POST(request(payload))).status, 403)
  assert.equal((await handlers(db, 'client', ownerId, 'owner@example.com', otherOrgId).POST(request(payload))).status, 404)
  assert.equal(db.rpcCalls.length, 1)
})

test('lost acceptance response retries its original revision even after the order is active', async () => {
  const db = database()
  const { order } = await publish(db)
  const payload = acceptance(order)
  const receipt = activeReceipt(order, payload)
  let attempts = 0
  db.onRpc = async (_name, args) => {
    assert.equal(args.p_expected_revision, 0)
    assert.equal(args.p_request, payload.requestId)
    if (++attempts === 1) {
      Object.assign(db.tables.service_orders[0], receipt.order)
      throw new Error('Response lost after atomic commit')
    }
    return { data: receipt, error: null }
  }
  const api = createClientActivationHandlers({ requireUser: authFor(db), now: () => now, logger: { error() {} } })
  assert.equal((await api.POST(request(payload))).status, 503)
  const recovered = await api.POST(request(payload))
  assert.equal(recovered.status, 200)
  assert.equal((await recovered.json()).order.revision, 1)
  assert.equal(attempts, 2)
})

test('database rejection codes stay concrete while provider details never reach the customer', async () => {
  for (const [code, status] of [['activation_terms_changed', 409], ['activation_acknowledgement_required', 400],
    ['activation_revision_conflict', 409], ['activation_request_conflict', 409],
    ['activation_organization_ineligible', 409], ['activation_signer_invalid', 403],
    ['activation_setup_incomplete', 409], ['activation_internal_test_billing_disabled', 409]]) {
    const db = database()
    const { order } = await publish(db)
    db.onRpc = async () => ({ data: null, error: { code: 'PT409', message: code, details: 'private-database-detail' } })
    const response = await handlers(db).POST(request(acceptance(order)))
    assert.equal(response.status, status)
    const text = await response.text()
    assert.ok(text.includes(code))
    assert.equal(text.includes('private-database-detail'), false)
  }
  const db = database()
  const { order } = await publish(db)
  db.onRpc = async () => ({ data: null, error: { message: 'provider-secret-and-query', code: 'XX000' } })
  const response = await handlers(db).POST(request(acceptance(order)))
  assert.equal(response.status, 503)
  assert.equal((await response.text()).includes('provider-secret'), false)
})

test('malformed or wrong-scope successful RPC replies remain retryable unknown outcomes', async () => {
  for (const alter of [receipt => { delete receipt.order }, receipt => { receipt.requestId = randomUUID() },
    receipt => { receipt.order.organization_id = otherOrgId }, receipt => { delete receipt.order.offer_hash }]) {
    const db = database()
    const { order } = await publish(db)
    const payload = acceptance(order)
    const receipt = activeReceipt(order, payload)
    alter(receipt)
    db.onRpc = async () => ({ data: receipt, error: null })
    const response = await handlers(db).POST(request(payload))
    assert.equal(response.status, 503)
    assert.equal((await response.json()).code, 'activation_result_unknown')
  }
})

test('new action cannot carry server-owned fields, omit stable UUID or use invalid revision', async () => {
  for (const patch of [{ support_ready: true }, { is_internal_test: true }, { accepted_by: otherId },
    { requestId: undefined }, { expectedRevision: null }, { expectedRevision: -1 }]) {
    const db = database()
    const { order } = await publish(db)
    const response = await handlers(db).POST(request(acceptance(order, patch)))
    assert.equal(response.status, 400)
    assert.equal(db.rpcCalls.length, 1)
  }
})

test('UUID casing returned by PostgreSQL preserves the exact browser request ID in a valid receipt', async () => {
  const db = database()
  const { order } = await publish(db)
  const payload = acceptance(order, { requestId: randomUUID().toUpperCase() })
  const receipt = activeReceipt(order, payload)
  receipt.requestId = receipt.requestId.toLowerCase()
  db.onRpc = async () => ({ data: receipt, error: null })
  const response = await handlers(db).POST(request(payload))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).requestId, payload.requestId)
})

test('GET exposes goals, actor-scoped retry identity and honest account versus setup state', async () => {
  const db = database()
  db.tables.organizations[0].is_internal_test = true
  db.tables.organizations[0].discovery_profile.desired_goals = 'Exercise the full customer activation flow.'
  const { order } = await publish(db)
  Object.assign(db.tables.service_orders[0], activeReceipt(order, acceptance(order)).order)
  Object.assign(db.tables.organizations[0], { client_status: 'active', support_ready: false,
    onboarding_status: 'in_progress', payment_status: 'none', agreement_status: 'none' })
  const response = await handlers(db).GET(new Request('https://kocreit.com/api/client-activation'))
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.viewerId, ownerId)
  assert.equal(result.organization.id, orgId)
  assert.equal(result.organization.isInternalTest, true)
  assert.equal(result.organization.supportReady, false)
  assert.equal(result.organization.paymentStatus, 'none')
  assert.equal(result.orders[0].is_internal_test, true)
  assert.equal(result.orders[0].setup_ready, false)
  assert.ok(result.orders[0].setup_blockers.length > 0)
  assert.equal(result.desiredGoals, 'Exercise the full customer activation flow.')
  assert.deepEqual(result.signerCandidates, [])
})

test('super_admin has the same staff publication boundary as admin', async () => {
  const db = database()
  const result = await publish(db, {}, 'super_admin')
  assert.equal(result.order.status, 'offered')
  const response = await handlers(db, 'super_admin', adminId).GET(new Request('https://kocreit.com/api/client-activation?organizationId=' + orgId))
  const body = await response.json()
  assert.equal(body.isAdmin, true)
  assert.equal(body.signerCandidates.length, 2)
})

test('paused and former organizations cannot receive new offers', async () => {
  for (const status of ['paused', 'former', null]) {
    const db = database()
    db.tables.organizations[0].client_status = status
    const response = await handlers(db, 'admin', adminId).POST(request(offerPayload(db)))
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'activation_organization_ineligible')
    assert.equal(db.rpcCalls.length, 0)
  }
})

test('cross-origin, oversized and malformed requests do not reach mutation RPCs', async () => {
  const db = database()
  const admin = handlers(db, 'admin', adminId)
  const foreign = new Request('https://kocreit.com/api/client-activation', { method: 'POST',
    headers: { Origin: 'https://attacker.example' }, body: JSON.stringify(offerPayload(db)) })
  assert.equal((await admin.POST(foreign)).status, 403)
  assert.equal((await admin.POST(request({ ...offerPayload(db), termsText: 'x'.repeat(70000) }))).status, 413)
  const malformed = new Request('https://kocreit.com/api/client-activation', { method: 'POST', body: '{invalid' })
  assert.equal((await admin.POST(malformed)).status, 400)
  assert.equal(db.rpcCalls.length, 0)
})
