import test from 'node:test'
import assert from 'node:assert/strict'
import { createComputerHandlers } from '../lib/computers-api.js'

const user = 'b15d8d24-3c0e-4044-853d-291cd0c71627'
const staffUser = '9e0df730-d934-49f0-8a47-9cc0e8036ae2'
const org = 'fae678eb-7ba1-4fd1-b8a0-bcb60df23c5c'
const foreignOrg = '7a845a2e-0175-4ea0-aaed-21247f11e7a1'
const device = '8f8081eb-ae75-4fdc-a84a-707909c2ad2e'
const pcDevice = '944ba56a-aa36-4e55-90d5-e3c143c5f5d5'
const foreignPc = '168acccf-016e-492c-8543-26b8b33c7049'
const enrollment = '288d5638-217e-4147-90f2-45e251fa0102'
const order = '5efc201e-b564-496d-a060-20f32856c370'
const binding = 'd28b66ad-c369-4f7a-8801-cf8b74454f83'
const now = Date.parse('2026-12-03T04:00:00Z')
const at = new Date(now).toISOString()

function request(body, { staff = false, origin = 'https://kocreit.com', query = '', raw } = {}) {
  return new Request(`https://kocreit.com/api/computers${staff ? '/admin' : ''}${query}`, body === undefined && raw === undefined
    ? { headers: { origin } }
    : { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) })
}

function enrolled(overrides = {}) {
  return {
    id: enrollment, organization_id: org, device_id: device, requested_by: user,
    name: 'Test Mac', platform: 'darwin', basis: 'operator', service_order_id: null,
    scope_evidence: 'PRIVATE_SCOPE: isolated QA computer; exact fixture only.',
    registration_input: { private: 'PRIVATE_REGISTRATION' },
    status: 'verified', pc_device_id: pcDevice, verified_by: staffUser,
    verified_at: at, created_at: at, revoked_at: null, revoked_by: null, ...overrides,
  }
}

function harness(options = {}) {
  const actorId = options.staff ? staffUser : user
  const profile = { id: actorId, organization_id: org, role: options.staff ? 'admin' : 'client', is_primary_contact: false }
  const tables = {
    organizations: [{ id: org, name: 'Test Customer', client_status: 'lead', support_ready: false }, { id: foreignOrg, name: 'Foreign Customer', client_status: 'active', support_ready: true }],
    profiles: [profile, { id: staffUser, organization_id: org, role: 'admin' }],
    service_orders: [{ id: order, organization_id: org, service_key: 'managed', status: 'onboarding' }],
    devices: [{ id: device, organization_id: org, name: 'Spoofable legacy name', os_family: 'darwin', support_status: 'enrolled', hostname: 'NOT_VERIFIED', last_seen_at: at }],
    computer_enrollments: [enrolled()],
    support_device_bindings: [{ id: binding, organization_id: org, device_id: device, pc_device_id: pcDevice, scope_kind: 'operator', service_order_id: null, approved_runbooks: ['health_diagnostics', 'managed_file_restore'], scope_evidence: 'PRIVATE_BINDING', runbook_config: { private: 'PRIVATE_CONTENT' }, approved_by: staffUser, expires_at: '2026-12-10T04:00:00Z', revoked_at: null }],
    ...structuredClone(options.tables || {}),
  }
  const reads = [], rpcs = [], providerCalls = [], failures = [], logs = []
  const service = {
    from(table) {
      reads.push(table)
      const filters = []; let single = false, limit = Infinity
      const q = {
        select() { return q }, order() { return q },
        eq(k, v) { filters.push(row => row[k] === v); return q },
        is(k, v) { filters.push(row => (row[k] ?? null) === v); return q },
        in(k, values) { filters.push(row => values.includes(row[k])); return q },
        neq(k, v) { filters.push(row => row[k] !== v); return q },
        limit(n) { limit = n; return q },
        maybeSingle() { single = true; return q }, single() { single = true; return q },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            const failure = failures.findIndex(f => f.table === table)
            if (failure >= 0) return { data: null, error: failures.splice(failure, 1)[0].error }
            const rows = (tables[table] || []).filter(row => filters.every(filter => filter(row))).slice(0, limit)
            return { data: structuredClone(single ? rows[0] || null : rows), error: null }
          }).then(resolve, reject)
        },
      }
      return q
    },
    async rpc(name, args) {
      rpcs.push({ name, args: structuredClone(args) })
      if (options.rpcError) return { data: null, error: options.rpcError }
      if (options.rpc) return options.rpc({ name, args, tables })
      if (name === 'computer_register') {
        const old = tables.computer_enrollments.find(row => row.id === args.p_request)
        if (old) {
          if (old.name !== args.p_name || old.platform !== args.p_platform || old.requested_by !== args.p_actor) return { data: null, error: { code: '23505', message: 'computer_request_conflict' } }
          return { data: structuredClone(old), error: null }
        }
        const row = enrolled({ id: args.p_request, device_id: args.p_existing_device || args.p_request, organization_id: args.p_organization, requested_by: args.p_actor, name: args.p_name, platform: args.p_platform, basis: args.p_basis, service_order_id: args.p_service_order, scope_evidence: args.p_scope_evidence, status: 'requested', pc_device_id: null, verified_at: null, verified_by: null })
        tables.computer_enrollments.push(row)
        return { data: structuredClone(row), error: null }
      }
      const row = tables.computer_enrollments.find(item => item.id === args.p_enrollment)
      if (!row) return { data: null, error: { code: 'P0002', message: 'computer_not_found' } }
      if (name === 'computer_verify') Object.assign(row, { status: 'verified', pc_device_id: args.p_pc_device, verified_at: at, verified_by: args.p_actor })
      if (name === 'computer_disconnect') Object.assign(row, { status: 'revoked', revoked_at: at, revoked_by: args.p_actor })
      return { data: structuredClone(row), error: null }
    },
  }
  const providerDevices = options.providerDevices || [{ id: pcDevice, label: 'QA Mac', hostname: 'qa-mac.local', platform: 'darwin', status: 'online', lastSeen: at }]
  const catalog = options.catalog || { device: { id: pcDevice, platform: 'darwin', status: 'online' }, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: ['system.health', 'system.info'].map(name => ({ name, availability: { supported: true } })) }
  const pc = {
    async listDevices() { providerCalls.push({ method: 'listDevices' }); if (options.providerError) throw options.providerError; return structuredClone(providerDevices) },
    async capabilities(id) { providerCalls.push({ method: 'capabilities', id }); if (options.catalogError) throw options.catalogError; return structuredClone(catalog) },
    async call() { assert.fail('Enrollment must not dispatch endpoint commands') },
  }
  const handlers = createComputerHandlers({
    requireUser: async () => options.auth || { user: { id: actorId, email_confirmed_at: at }, profile, service },
    staff: options.staff === true, getPc: () => pc, configured: () => options.configured !== false,
    getEnrollmentPc: options.getEnrollmentPc, enrollmentConfigured: () => options.enrollmentConfigured === true,
    getInvitation: options.getInvitation, customerRelease: options.customerRelease === true,
    now: () => now, logger: { error(...args) { logs.push(args) } },
  })
  return { handlers, tables, service, reads, rpcs, providerCalls, failures, logs }
}

test('computer endpoints refuse missing auth, identity mismatch and unconfirmed email before database/provider access', async () => {
  const cases = [
    { auth: { error: 'Authentication required.', status: 401 }, status: 401 },
    { auth: { user: { id: user, email_confirmed_at: at }, profile: { id: staffUser, organization_id: org, role: 'client' } }, status: 403 },
    { auth: { user: { id: user }, profile: { id: user, organization_id: org, role: 'client' } }, status: 403 },
  ]
  for (const scenario of cases) {
    const h = harness(scenario)
    assert.equal((await h.handlers.GET(request())).status, scenario.status)
    assert.equal((await h.handlers.POST(request({ action: 'disconnect', enrollmentId: enrollment }))).status, scenario.status)
    assert.equal(h.reads.length, 0); assert.equal(h.rpcs.length, 0); assert.equal(h.providerCalls.length, 0)
  }
})

test('staff route refuses a customer even when the customer supplies an organization identifier', async () => {
  const h = harness({ staff: true, auth: { user: { id: user, email_confirmed_at: at }, profile: { id: user, organization_id: org, role: 'client' } } })
  assert.equal((await h.handlers.GET(request(undefined, { staff: true, query: `?organizationId=${org}` }))).status, 403)
  assert.equal((await h.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice }, { staff: true }))).status, 403)
  assert.equal(h.reads.length, 0); assert.equal(h.providerCalls.length, 0)
})

test('cross-origin writes are refused before authorization or provider work', async () => {
  const h = harness()
  const response = await h.handlers.POST(request({ action: 'disconnect', enrollmentId: enrollment }, { origin: 'https://foreign.example' }))
  assert.equal(response.status, 403); assert.equal(h.reads.length, 0); assert.equal(h.rpcs.length, 0); assert.equal(h.providerCalls.length, 0)
})

test('customer view uses verified enrollment and exposes no provider target, private scope or unrelated fleet', async () => {
  const h = harness({ providerDevices: [{ id: pcDevice, platform: 'darwin', status: 'online', hostname: 'qa-mac.local', lastSeen: at }, { id: foreignPc, platform: 'win32', status: 'online', label: 'PRIVATE_FLEET' }] })
  h.tables.computer_enrollments.push(enrolled({ id: foreignOrg, organization_id: foreignOrg, name: 'PRIVATE_OTHER_CUSTOMER', pc_device_id: foreignPc }))
  const response = await h.handlers.GET(request()); assert.equal(response.status, 200)
  const body = await response.json(); assert.equal(body.computers.length, 1)
  assert.equal(body.computers[0].name, 'Test Mac'); assert.equal(body.computers[0].connection.state, 'online')
  assert.equal(body.computers[0].support.state, 'available')
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_|NOT_VERIFIED|scope_evidence|registration_input|runbook_config|pc_device_id/)
  assert.ok(!JSON.stringify(body).includes(pcDevice)); assert.ok(!JSON.stringify(body).includes(foreignPc))
})

test('a spoofed legacy enrolled flag cannot manufacture a verified computer or support authority', async () => {
  const h = harness({ tables: { computer_enrollments: [], support_device_bindings: [] } })
  const body = await (await h.handlers.GET(request())).json()
  assert.deepEqual(body.computers, [])
  assert.ok(!JSON.stringify(body).includes('NOT_VERIFIED'))
})

test('provider unavailable, missing and offline states never display a currently connected device', async () => {
  for (const options of [
    { configured: false },
    { providerError: Object.assign(new Error('PRIVATE_PROVIDER_SECRET'), { code: 'PC_TRANSPORT_UNAVAILABLE' }) },
    { providerDevices: [] },
    { providerDevices: [{ id: pcDevice, platform: 'darwin', status: 'offline' }] },
  ]) {
    const h = harness(options)
    const response = await h.handlers.GET(request()); assert.equal(response.status, 200)
    const body = await response.json()
    assert.notEqual(body.computers[0].connection.state, 'online')
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_PROVIDER_SECRET/)
  }
})

test('support readiness requires current exact binding, unexpired scope, current staff approver and unpaused organization', async () => {
  for (const mutate of [
    h => { h.tables.support_device_bindings[0].expires_at = at },
    h => { h.tables.support_device_bindings[0].revoked_at = at },
    h => { h.tables.support_device_bindings[0].pc_device_id = foreignPc },
    h => { h.tables.profiles.find(p => p.id === staffUser).role = 'client' },
    h => { h.tables.organizations[0].client_status = 'paused' },
    h => { h.tables.organizations[0].client_status = 'former' },
  ]) {
    const h = harness(); mutate(h)
    const body = await (await h.handlers.GET(request())).json()
    assert.notEqual(body.computers[0].support.state, 'available')
  }
})

test('pre-activation enrollment never makes normal service-order execution available', async () => {
  const h = harness()
  Object.assign(h.tables.computer_enrollments[0], { basis: 'service_order', service_order_id: order })
  Object.assign(h.tables.support_device_bindings[0], { scope_kind: 'service_order', service_order_id: order })
  let body = await (await h.handlers.GET(request())).json()
  assert.notEqual(body.computers[0].support.state, 'available')
  h.tables.service_orders[0].status = 'active'
  body = await (await h.handlers.GET(request())).json(); assert.notEqual(body.computers[0].support.state, 'available')
  Object.assign(h.tables.organizations[0], { client_status: 'active', support_ready: true })
  body = await (await h.handlers.GET(request())).json(); assert.equal(body.computers[0].support.state, 'available')
})

test('same-org confirmed member can register during onboarding and only server-derived authority enters the RPC', async () => {
  const h = harness({ tables: { computer_enrollments: [] } })
  const body = { action: 'register', requestId: enrollment, name: 'New laptop', platform: 'darwin', serviceOrderId: order }
  const response = await h.handlers.POST(request(body)); assert.equal(response.status, 200)
  assert.equal(h.rpcs.length, 1)
  assert.equal(h.rpcs[0].name, 'computer_register')
  assert.equal(h.rpcs[0].args.p_actor, user); assert.equal(h.rpcs[0].args.p_organization, org)
  assert.equal(h.rpcs[0].args.p_basis, 'service_order')
  assert.equal(h.rpcs[0].args.p_service_order, order)
  assert.equal(h.rpcs[0].args.p_existing_device, null)
  assert.equal(h.providerCalls.length, 0)
  assert.equal(h.tables.computer_enrollments[0].status, 'requested')
})

test('customer cannot choose operator enrollment, an existing endpoint or a foreign organization', async () => {
  for (const additions of [{ basis: 'operator' }, { existingDeviceId: device }, { organizationId: foreignOrg }, { pcDeviceId: pcDevice, status: 'verified' }]) {
    const h = harness({ tables: { computer_enrollments: [] } })
    const response = await h.handlers.POST(request({ action: 'register', requestId: enrollment, name: 'New laptop', platform: 'darwin', serviceOrderId: order, ...additions }))
    if (response.status === 200) {
      assert.equal(h.rpcs[0].args.p_basis, 'service_order'); assert.equal(h.rpcs[0].args.p_existing_device, null)
      assert.equal(h.rpcs[0].args.p_organization, org); assert.ok(!Object.hasOwn(h.rpcs[0].args, 'p_pc_device'))
      assert.equal(h.tables.computer_enrollments[0].status, 'requested')
    } else assert.ok([400, 403].includes(response.status))
  }
})

test('registration replay retains one request and rejects changed request details', async () => {
  const h = harness({ tables: { computer_enrollments: [] } })
  const body = { action: 'register', requestId: enrollment, name: 'New laptop', platform: 'darwin', serviceOrderId: order }
  assert.equal((await h.handlers.POST(request(body))).status, 200)
  assert.equal((await h.handlers.POST(request(body))).status, 200)
  assert.equal(h.tables.computer_enrollments.length, 1)
  assert.equal((await h.handlers.POST(request({ ...body, name: 'Changed laptop' }))).status, 409)
  assert.equal(h.tables.computer_enrollments[0].name, 'New laptop')
})

test('a lost post-commit inventory read stays uncertain and the original registration recovers without duplication', async () => {
  const h = harness({ tables: { computer_enrollments: [] } })
  h.failures.push({ table: 'computer_enrollments', error: { code: 'TEST_READ_INTERRUPTED', message: 'PRIVATE_READ_FAILURE' } })
  const body = { action: 'register', requestId: enrollment, name: 'New laptop', platform: 'darwin', serviceOrderId: order }
  const first = await h.handlers.POST(request(body))
  assert.equal(first.status, 503)
  const result = await first.json(); assert.equal(result.code, 'computer_status_unavailable')
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_READ_FAILURE/)
  assert.equal(h.tables.computer_enrollments.length, 1)
  assert.equal((await h.handlers.POST(request(body))).status, 200)
  assert.equal(h.tables.computer_enrollments.length, 1)
  assert.deepEqual(h.rpcs[0], h.rpcs[1])
})

test('post-commit inventory limit is uncertain rather than a false definitive registration refusal', async () => {
  const history = Array.from({ length: 200 }, (_, index) => enrolled({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    status: 'revoked', revoked_at: at, revoked_by: user,
  }))
  const h = harness({ tables: { computer_enrollments: history } })
  const response = await h.handlers.POST(request({ action: 'register', requestId: enrollment, name: 'New laptop', platform: 'darwin', serviceOrderId: order }))
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'computer_status_unavailable')
  assert.equal(h.tables.computer_enrollments.filter(row => row.id === enrollment).length, 1)
})

test('staff verify refuses offline, wrong target, wrong platform or unsupported catalogs without writing verification', async () => {
  const normal = { device: { id: pcDevice, platform: 'darwin', status: 'online' }, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: ['system.health', 'system.info'].map(name => ({ name, availability: { supported: true } })) }
  const cases = [
    { providerDevices: [{ id: pcDevice, platform: 'darwin', status: 'offline' }] },
    { providerDevices: [{ id: foreignPc, platform: 'darwin', status: 'online' }] },
    { catalog: { ...normal, device: { ...normal.device, id: foreignPc } } },
    { catalog: { ...normal, device: { ...normal.device, platform: 'win32' } } },
    { catalog: { ...normal, device: { ...normal.device, status: 'offline' } } },
    { catalog: { ...normal, catalogSource: 'STATIC_FALLBACK' } },
    { catalog: { ...normal, tools: [{ name: 'system.health', availability: { supported: false } }, { name: 'system.info' }] } },
    { catalog: { ...normal, tools: [{ name: 'system.health' }] } },
  ]
  for (const options of cases) {
    const h = harness({ staff: true, ...options, tables: { computer_enrollments: [enrolled({ status: 'requested', pc_device_id: null, verified_at: null, verified_by: null })] } })
    const response = await h.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice }, { staff: true }))
    assert.equal(response.status, 409); assert.equal(h.rpcs.length, 0)
  }
})

test('staff verification persists only fresh server-observed exact identity without endpoint commands', async () => {
  const h = harness({ staff: true, tables: { computer_enrollments: [enrolled({ status: 'requested', pc_device_id: null, verified_at: null, verified_by: null })] } })
  const spoof = await h.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice, hostname: 'CLIENT_SPOOF', platform: 'win32', observedAt: '2099-01-01T00:00:00Z' }, { staff: true }))
  assert.equal(spoof.status, 400); assert.equal(h.rpcs.length, 0); assert.equal(h.providerCalls.length, 0)
  const response = await h.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice }, { staff: true }))
  assert.equal(response.status, 200)
  const rpc = h.rpcs.find(r => r.name === 'computer_verify'); assert.ok(rpc)
  assert.equal(rpc.args.p_pc_device, pcDevice); assert.equal(rpc.args.p_platform, 'darwin')
  assert.equal(rpc.args.p_hostname, 'qa-mac.local'); assert.equal(rpc.args.p_observed_at, at)
  assert.equal(rpc.args.p_actor, staffUser)
  assert.ok(h.providerCalls.some(call => call.method === 'capabilities' && call.id === pcDevice))
})

test('scoped provider inventory may omit hostname without weakening exact UUID and platform verification', async () => {
  const h = harness({
    staff: true,
    providerDevices: [{ id: pcDevice, platform: 'darwin', status: 'online' }],
    tables: { computer_enrollments: [enrolled({ status: 'requested', pc_device_id: null, verified_at: null, verified_by: null })] },
  })
  const response = await h.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice }, { staff: true }))
  assert.equal(response.status, 200)
  const rpc = h.rpcs.find(call => call.name === 'computer_verify')
  assert.equal(rpc.args.p_hostname, null)
  assert.equal(rpc.args.p_pc_device, pcDevice); assert.equal(rpc.args.p_platform, 'darwin')
})

test('customer cannot verify provider identity and cannot disconnect a foreign organization computer', async () => {
  const h = harness()
  assert.equal((await h.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice }))).status, 403)
  h.tables.computer_enrollments[0].organization_id = foreignOrg
  const response = await h.handlers.POST(request({ action: 'disconnect', enrollmentId: enrollment }))
  assert.ok([403,404].includes(response.status)); assert.equal(h.rpcs.length, 0); assert.equal(h.providerCalls.length, 0)
})

test('same-org disconnect uses server actor and retains a revoked record without provider-wide revocation', async () => {
  const h = harness()
  const response = await h.handlers.POST(request({ action: 'disconnect', enrollmentId: enrollment }))
  assert.equal(response.status, 200)
  assert.equal(h.rpcs[0].name, 'computer_disconnect'); assert.equal(h.rpcs[0].args.p_actor, user)
  assert.equal(h.rpcs[0].args.p_enrollment, enrollment)
  assert.equal(h.tables.computer_enrollments[0].status, 'revoked'); assert.equal(h.providerCalls.length, 0)
})

test('malformed, excessive and unsupported mutation requests do not write', async () => {
  for (const value of [{ raw: '{broken' }, { raw: 'x'.repeat(25000) }, { body: { action: 'invented' } }, { body: [] }]) {
    const h = harness()
    const response = await h.handlers.POST(request(value.body, { raw: value.raw }))
    assert.equal(response.status, 400); assert.equal(h.rpcs.length, 0); assert.equal(h.providerCalls.length, 0)
  }
})

test('database and provider failures return bounded safe errors without leaking private detail', async () => {
  const h = harness({ rpcError: { code: 'XX000', message: 'PRIVATE_DATABASE_SECRET in failed SQL' } })
  const response = await h.handlers.POST(request({ action: 'disconnect', enrollmentId: enrollment }))
  assert.equal(response.status, 503)
  assert.doesNotMatch(await response.text(), /PRIVATE_DATABASE_SECRET|failed SQL/)
  const p = harness({ staff: true, providerError: Object.assign(new Error('PRIVATE_PROVIDER_SECRET'), { code: 'PC_TRANSPORT_UNAVAILABLE' }), tables: { computer_enrollments: [enrolled({ status: 'requested', pc_device_id: null, verified_at: null, verified_by: null })] } })
  const providerResponse = await p.handlers.POST(request({ action: 'verify', enrollmentId: enrollment, pcDeviceId: pcDevice }, { staff: true }))
  assert.ok([409,503].includes(providerResponse.status)); assert.doesNotMatch(await providerResponse.text(), /PRIVATE_PROVIDER_SECRET/)
})

// HTTP/response-loss fixtures complement the native PostgreSQL tests. These
// RPC stand-ins do not claim to prove database isolation or locking.
function automaticHarness({ staff = false, internal = true, issueLost = false, revokeLost = false, grantLost = false } = {}) {
  let provider = null, failIssue = issueLost, failRevoke = revokeLost, failGrant = grantLost
  const integrationId = 'kocre-qualification', invitation = 'x'.repeat(43)
  const calls = [], grants = new Set()
  const providerClient = {
    origin: 'https://hub.example.test', integrationId,
    async issue(input) {
      calls.push({ method: 'issue', input: structuredClone(input) })
      provider ||= { version: 1, integrationId, organizationId: org, enrollmentId: enrollment, issueRequestId: input.requestId,
        invitationHash: input.invitationHash, label: input.label, platform: input.platform, phase: 'invited', expiresAt: input.expiresAt,
        createdAt: now, consumedAt: null, revokedAt: null, device: null,
        grant: { policyId: null, revision: 0, expiresAt: null, revokedAt: null, active: false } }
      if (failIssue) { failIssue = false; throw Object.assign(new Error('PRIVATE_LOST_ISSUE'), { code: 'PC_TRANSPORT_UNAVAILABLE' }) }
      return structuredClone(provider)
    },
    async status(input) {
      calls.push({ method: 'status', input: structuredClone(input) })
      if (!provider) throw Object.assign(new Error('not yet issued'), { code: 'INTEGRATION_ENROLLMENT_UNKNOWN', effectOutcome: 'not_started' })
      return structuredClone(provider)
    },
    async grant(input) {
      calls.push({ method: 'grant', input: structuredClone(input) })
      if (!grants.has(input.requestId)) { grants.add(input.requestId); provider.grant = { policyId: input.policyId, revision: input.expectedRevision + 1, expiresAt: input.expiresAt, revokedAt: null, active: true } }
      if (failGrant) { failGrant = false; throw new Error('PRIVATE_LOST_GRANT') }
      return structuredClone(provider)
    },
    async revoke(input) {
      calls.push({ method: 'revoke', input: structuredClone(input) })
      if (failRevoke) { failRevoke = false; throw new Error('PRIVATE_LOST_REVOKE') }
      provider.phase = 'revoked'; provider.revokedAt = now; provider.grant = { ...provider.grant, revision: provider.grant.revision + 1, active: false, revokedAt: now }
      return structuredClone(provider)
    },
  }
  const h = harness({ staff, enrollmentConfigured: true, getEnrollmentPc: () => providerClient, getInvitation: () => invitation,
    tables: {
      organizations: [{ id: org, name: 'Automatic customer', client_status: 'active', support_ready: false, is_internal_test: internal }],
      computer_enrollments: [enrolled({ status: 'requested', pc_device_id: null, verified_at: null, verified_by: null, verification_source: 'staff', basis: 'service_order', service_order_id: order })],
      support_device_bindings: [], computer_setup_operations: [], computer_diagnostic_authorizations: [],
    },
    rpc({ name, args, tables }) {
      const e = tables.computer_enrollments[0]
      let s = tables.computer_setup_operations[0]
      if (name === 'computer_setup_prepare') {
        if (s && (s.request_id !== args.p_request || s.invitation_hash !== args.p_invitation_hash)) return { data: null, error: { code: 'PT409', message: 'computer_setup_request_conflict' } }
        if (!s) {
          s = { enrollment_id: e.id, organization_id: e.organization_id, request_id: args.p_request, requested_by: args.p_actor,
            integration_id: args.p_integration, invitation_hash: args.p_invitation_hash, invitation_expires_at: new Date(now + 86400000).toISOString(),
            desired_state: 'active', phase: 'preparing', provider_revision: 0, provider_status: null, revoke_request_id: '3715da7b-3fd8-42ac-a6c5-fd80363d1b62', created_at: at }
          tables.computer_setup_operations.push(s)
        }
        return { data: structuredClone(s) }
      }
      if (name === 'computer_setup_record') {
        Object.assign(s, { phase: args.p_status.phase, provider_revision: args.p_status.grant.revision, provider_status: structuredClone(args.p_status), last_synced_at: at })
        if (args.p_status.phase === 'revoked' || args.p_status.device?.status === 'revoked') { s.desired_state = 'revoked'; e.status = 'revoked' }
        if (s.desired_state === 'active' && args.p_status.phase === 'consumed') Object.assign(e, { status: 'verified', pc_device_id: args.p_status.device.id, verification_source: 'hub_enrollment', verified_by: null, verified_at: at })
        return { data: structuredClone(s) }
      }
      if (name === 'computer_disconnect') {
        Object.assign(e, { status: 'revoked', revoked_at: at })
        if (s) s.desired_state = 'revoked'
        for (const b of tables.support_device_bindings) b.revoked_at = at
        return { data: structuredClone(e) }
      }
      if (name === 'computer_diagnostics_prepare') {
        let a = tables.computer_diagnostic_authorizations.find(value => value.id === args.p_request)
        if (a?.cancelled_at) return { data: null, error: { code: 'PT409', message: 'computer_diagnostics_closed' } }
        a ||= { id: args.p_request, enrollment_id: e.id, organization_id: org, requested_by: args.p_actor, scope_kind: 'operator',
          scope_evidence: args.p_evidence, policy_id: 'kocre-health-diagnostics-v1', expected_revision: s.provider_revision, expires_at: new Date(now + 86400000).toISOString(), confirmed_at: null, cancelled_at: null }
        if (!tables.computer_diagnostic_authorizations.some(value => value.id === a.id)) tables.computer_diagnostic_authorizations.push(a)
        return { data: structuredClone(a) }
      }
      if (name === 'computer_diagnostics_reconcile') {
        const a = tables.computer_diagnostic_authorizations.find(value => !value.confirmed_at && !value.cancelled_at)
        if (!a) return { data: { state: 'none' } }
        if (Date.parse(a.expires_at) <= now) {
          Object.assign(a, { cancelled_at: at, closure_reason: 'expired' })
          return { data: { state: 'expired', authorization: structuredClone(a) } }
        }
        if (args.p_status.grant.active && args.p_status.grant.revision === a.expected_revision + 1 && args.p_status.grant.expiresAt === Date.parse(a.expires_at)) {
          Object.assign(a, { confirmed_at: at, binding_id: binding })
          return { data: { state: 'confirmed', authorization: structuredClone(a) } }
        }
        return { data: { state: 'pending', authorization: structuredClone(a) } }
      }
      if (name === 'computer_diagnostics_confirm') {
        const a = tables.computer_diagnostic_authorizations.find(value => value.id === args.p_request)
        Object.assign(a, { confirmed_at: at, binding_id: binding })
        Object.assign(s, { provider_status: args.p_status, provider_revision: args.p_status.grant.revision, last_synced_at: at })
        tables.support_device_bindings.push({ id: binding, organization_id: org, device_id: e.device_id, pc_device_id: e.pc_device_id,
          approved_runbooks: ['health_diagnostics'], runbook_config: {}, approved_by: staffUser, scope_kind: 'operator', scope_evidence: a.scope_evidence,
          expires_at: a.expires_at, provider_kind: 'integration', provider_enrollment_id: e.id, provider_integration_id: integrationId, provider_grant_revision: 1, revoked_at: null })
        return { data: structuredClone(a) }
      }
      assert.fail(`Unexpected automatic fixture RPC: ${name}`)
    },
  })
  const customerHandlers = createComputerHandlers({
    requireUser: async () => ({ user: { id: user, email_confirmed_at: at }, profile: { id: user, organization_id: org, role: 'client' }, service: h.service }),
    getEnrollmentPc: () => providerClient, enrollmentConfigured: () => true, getInvitation: () => invitation,
    getPc: () => ({ listDevices: async () => [] }), configured: () => true, now: () => now,
  })
  return { ...h, calls, invitation, customerHandlers, revokeDevice() { provider.device.status = 'revoked'; provider.grant.active = false }, consume() {
    provider.phase = 'consumed'; provider.consumedAt = now
    provider.device = { id: pcDevice, platform: 'darwin', label: 'Test Mac', hostname: 'qa.example.test', status: 'online', lastSeen: now, capabilities: [] }
  } }
}

test('automatic setup remains a marked internal qualification and ordinary customers retain assisted setup', async () => {
  const h = automaticHarness({ internal: false })
  const snapshot = await (await h.handlers.GET(request())).json()
  assert.equal(snapshot.setup.mode, 'assisted'); assert.equal(snapshot.computers[0].setup.canPrepare, false)
  const response = await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }))
  assert.equal(response.status, 409); assert.equal(h.calls.length, 0); assert.equal(h.rpcs.length, 0)
})

test('customer cannot select provider target, raw invitation, native policy, or approve diagnostics', async () => {
  const h = automaticHarness()
  for (const extra of [{ pcDeviceId: pcDevice }, { organizationId: foreignOrg }, { invitation: 'forged' }, { tools: ['process.exec'] }]) {
    const response = await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order, ...extra }))
    assert.equal(response.status, 400)
  }
  assert.equal((await h.handlers.POST(request({ action: 'authorize_diagnostics', enrollmentId: enrollment, requestId: order, scopeEvidence: 'Give me arbitrary access' }))).status, 403)
  h.tables.computer_enrollments[0].organization_id = foreignOrg
  assert.equal((await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }))).status, 404)
  assert.equal(h.calls.length, 0); assert.equal(h.rpcs.length, 0)
})

test('lost issue response recovers one original invitation and only its download response contains the secret', async () => {
  const h = automaticHarness({ issueLost: true }), input = { action: 'prepare_setup', enrollmentId: enrollment, requestId: order }
  const first = await h.handlers.POST(request(input)); assert.equal(first.status, 503)
  assert.doesNotMatch(await first.text(), /PRIVATE_LOST_ISSUE/)
  const recovered = await h.handlers.POST(request(input)); assert.equal(recovered.status, 200)
  const body = await recovered.json(); assert.equal(body.installation.invitation, h.invitation)
  assert.equal(body.installation.protocolVersion, 2); assert.equal(body.installation.url, 'https://hub.example.test')
  assert.equal(body.installation.organizationId, org); assert.equal(body.installation.enrollmentId, enrollment)
  assert.deepEqual(h.calls[0], h.calls[1]); assert.equal(h.tables.computer_setup_operations.length, 1)
  const view = await (await h.handlers.GET(request())).json()
  assert.equal(view.computers[0].setup.requestId, order); assert.equal(view.computers[0].setup.canPrepare, true)
  assert.equal(view.computers[0].setup.runtime.available, false)
  assert.ok(!JSON.stringify(view).includes(h.invitation)); assert.doesNotMatch(JSON.stringify(view), /invitation_hash|integration_id|pc_device_id|PRIVATE_SCOPE/)
})

test('reconciliation adopts the hub-proven computer while preserving truthful commercial readiness', async () => {
  const h = automaticHarness()
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }))
  h.consume()
  const response = await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.computer.status, 'verified'); assert.equal(body.computer.verificationSource, 'hub_enrollment')
  assert.equal(body.computer.connection.state, 'online'); assert.equal(body.computer.setup.phase, 'verified')
  assert.equal(body.computer.support.state, 'unavailable'); assert.equal(h.tables.organizations[0].support_ready, false)
  assert.equal(h.tables.computer_enrollments[0].verified_by, null)
  assert.ok(!JSON.stringify(body).includes(pcDevice)); assert.ok(!JSON.stringify(body).includes(h.invitation))
  h.tables.computer_setup_operations[0].last_synced_at = new Date(now - 61000).toISOString()
  const stale = await (await h.handlers.GET(request())).json()
  assert.equal(stale.computers[0].connection.state, 'unavailable')
})

test('disconnect blocks Kocre immediately and retries the original provider revoke after interruption', async () => {
  const h = automaticHarness({ revokeLost: true })
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }))
  h.consume(); await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }))
  const first = await (await h.handlers.POST(request({ action: 'disconnect', enrollmentId: enrollment }))).json()
  assert.equal(first.success, true); assert.equal(first.providerPending, true)
  assert.equal(first.computer.status, 'revoked'); assert.equal(first.computer.setup.phase, 'disconnecting')
  const second = await (await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }))).json()
  assert.equal(second.computer.setup.phase, 'revoked')
  const revokes = h.calls.filter(call => call.method === 'revoke')
  assert.equal(revokes.length, 2); assert.deepEqual(revokes[0].input, revokes[1].input)
})

test('staff authorization provisions only the saved health policy with finite expiry and real approver', async () => {
  const h = automaticHarness({ staff: true })
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }, { staff: true }))
  h.consume(); await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }, { staff: true }))
  const input = { action: 'authorize_diagnostics', enrollmentId: enrollment, requestId: binding, scopeEvidence: 'Internal QA: run read-only health diagnostics on this exact test endpoint.' }
  const response = await h.handlers.POST(request(input, { staff: true })); assert.equal(response.status, 200)
  const body = await response.json(), grant = h.calls.find(call => call.method === 'grant')
  assert.equal(body.computer.setup.grant.state, 'active'); assert.equal(body.computer.support.state, 'available')
  assert.equal(grant.input.policyId, 'kocre-health-diagnostics-v1'); assert.equal(grant.input.expiresAt, now + 86400000)
  assert.equal(grant.input.deviceId, pcDevice)
  assert.equal(h.tables.support_device_bindings[0].approved_by, staffUser)
  assert.equal(h.tables.organizations[0].support_ready, false)
  h.tables.organizations[0].is_internal_test = false
  const changed = await (await h.handlers.GET(request(undefined, { staff: true }))).json()
  assert.equal(changed.computers[0].support.state, 'unavailable')
  assert.equal(changed.computers[0].setup.canAuthorizeDiagnostics, false)
})

test('same-org customer recovers an admin-issued connection file without a new issue or issuer impersonation', async () => {
  const h = automaticHarness({ staff: true })
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }, { staff: true }))
  const view = await (await h.customerHandlers.GET(request())).json()
  assert.equal(view.computers[0].setup.canPrepare, false); assert.equal(view.computers[0].setup.canDownload, true)
  assert.equal(view.computers[0].setup.requestId, null)
  const response = await h.customerHandlers.POST(request({ action: 'download_setup', enrollmentId: enrollment }))
  assert.equal(response.status, 200); assert.equal((await response.json()).installation.invitation, h.invitation)
  assert.equal(h.calls.filter(call => call.method === 'issue').length, 1)
  assert.equal(h.tables.computer_setup_operations[0].requested_by, staffUser)
  assert.equal(h.rpcs.filter(call => call.name === 'computer_setup_prepare').length, 1)
  assert.equal(h.rpcs.at(-1).args.p_actor, user)
})

test('lost grant response is reconciled to the original successful authorization without reissuing', async () => {
  const h = automaticHarness({ staff: true, grantLost: true })
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }, { staff: true }))
  h.consume(); await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }, { staff: true }))
  const response = await h.handlers.POST(request({ action: 'authorize_diagnostics', enrollmentId: enrollment, requestId: binding, scopeEvidence: 'Explicit internal QA health checks for the test endpoint.' }, { staff: true }))
  assert.equal(response.status, 200)
  assert.equal(h.calls.filter(call => call.method === 'grant').length, 1)
  assert.equal(h.tables.computer_diagnostic_authorizations[0].confirmed_at, at)
})

test('expired pending authorization returns a terminal reconciled result and permits a fresh approval', async () => {
  const h = automaticHarness({ staff: true })
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }, { staff: true }))
  h.consume(); await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }, { staff: true }))
  h.tables.computer_diagnostic_authorizations.push({ id: binding, enrollment_id: enrollment, organization_id: org, requested_by: staffUser,
    scope_kind: 'operator', scope_evidence: 'Earlier exact QA approval whose finite time has expired.', expected_revision: 0,
    policy_id: 'kocre-health-diagnostics-v1', expires_at: new Date(now - 1).toISOString(), confirmed_at: null, cancelled_at: null })
  const input = { action: 'authorize_diagnostics', enrollmentId: enrollment, requestId: binding, scopeEvidence: 'Earlier exact QA approval whose finite time has expired.' }
  const response = await h.handlers.POST(request(input, { staff: true }))
  assert.equal(response.status, 409); assert.equal((await response.json()).code, 'computer_diagnostics_closed')
  assert.equal(h.calls.filter(call => call.method === 'grant').length, 0)
  assert.equal(h.tables.computer_diagnostic_authorizations[0].closure_reason, 'expired')
  const next = await h.handlers.POST(request({ ...input, requestId: device }, { staff: true }))
  assert.equal(next.status, 200)
  assert.equal(h.calls.filter(call => call.method === 'grant').length, 1)
})

test('an owner-revoked endpoint is terminal even while its enrollment phase remains consumed', async () => {
  const h = automaticHarness({ staff: true })
  await h.handlers.POST(request({ action: 'prepare_setup', enrollmentId: enrollment, requestId: order }, { staff: true }))
  h.consume(); await h.handlers.POST(request({ action: 'reconcile_setup', enrollmentId: enrollment }, { staff: true }))
  h.revokeDevice()
  const response = await h.handlers.POST(request({ action: 'authorize_diagnostics', enrollmentId: enrollment, requestId: binding, scopeEvidence: 'Read-only health diagnostics for internal QA only.' }, { staff: true }))
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'computer_enrollment_revoked')
  assert.equal(h.calls.filter(call => call.method === 'grant').length, 0)
  assert.equal(h.tables.computer_diagnostic_authorizations.length, 0)
  const view = await (await h.handlers.GET(request(undefined, { staff: true }))).json()
  assert.equal(view.computers[0].setup.canAuthorizeDiagnostics, false)
  assert.equal(view.computers[0].setup.phase, 'disconnecting')
})
