import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createSupportAdminHandlers } from '../lib/support/admin.js'

const user = 'b15d8d24-3c0e-4044-853d-291cd0c71627', org = 'fae678eb-7ba1-4fd1-b8a0-bcb60df23c5c'
const device = '8f8081eb-ae75-4fdc-a84a-707909c2ad2e', pcDevice = '944ba56a-aa36-4e55-90d5-e3c143c5f5d5'
const requestId = '288d5638-217e-4147-90f2-45e251fa0102'
const now = Date.parse('2026-12-02T12:00:00Z')
const expectedContent = '{"mode":"healthy","source":"synthetic-test"}\n'
const config = { path: '/safe/qa/config.json', expectedContent, expectedBytes: Buffer.byteLength(expectedContent), expectedSha256: createHash('sha256').update(expectedContent).digest('hex') }
const payload = { action: 'bind', requestId, organizationId: org, deviceId: device, pcDeviceId: pcDevice, approvedRunbooks: ['managed_file_restore'], scopeKind: 'operator', scopeEvidence: 'Synthetic test: explicit operator-authorized isolated fixture restoration only.', expiresAt: '2026-12-09T12:00:00Z', runbookConfig: { managed_file_restore: config } }
const req = (body, origin = 'https://kocreit.com') => new Request('https://kocreit.com/api/support/admin', { method: 'POST', headers: { origin }, body: JSON.stringify(body) })
function harness(options = {}) {
  const rows = { devices: [{ id: device, organization_id: options.wrongOrg ? user : org }], support_device_bindings: options.existing ? [options.existing] : [], technician_jobs: options.jobs || [] }
  const calls = [], mutations = [], providerCalls = []
  const service = { from(table) {
    calls.push(table)
    let mode = 'select', value, single = false
    const filters = []
    const q = {
      select() { return q }, order() { return q }, limit() { return q }, eq(k,v) { filters.push([k,v]); return q }, is(k,v) { filters.push([k,v]); return q },
      maybeSingle() { single = true; return q }, single() { single = true; return q },
      insert(row) { mode = 'insert'; value = row; return q }, update(row) { mode = 'update'; value = row; return q },
      then(resolve, reject) { return Promise.resolve().then(() => {
        if (mode === 'insert') { mutations.push(value); rows[table].push({ ...value, approved_at: new Date(now).toISOString(), revoked_at: null }) }
        const matched = rows[table].filter(row => filters.every(([k,v]) => row[k] === v))
        if (mode === 'update') matched.forEach(row => { Object.assign(row, value); mutations.push(value) })
        return { data: single ? (mode === 'insert' ? rows[table].at(-1) : matched[0]) || null : matched }
      }).then(resolve, reject) },
    }
    return q
  } }
  const catalog = { device: { id: options.wrongCatalog ? user : pcDevice }, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: ['system.health','system.info','filesystem.info','filesystem.read','filesystem.write'].map(name => ({ name })) }
  const pc = { async listDevices() { providerCalls.push('list'); return [{ id: pcDevice, platform: 'darwin', status: options.offline ? 'offline' : 'online' }] }, async capabilities() { providerCalls.push('capabilities'); return catalog } }
  const handlers = createSupportAdminHandlers({ requireUser: async () => options.auth || { user: { id: user, email_confirmed_at: 'yes' }, profile: { id: user, role: 'admin' }, service }, getPc: () => pc, configured: () => options.configured !== false, now: () => now, logger: { error() {} } })
  return { handlers, rows, calls, mutations, providerCalls }
}

test('binding endpoint refuses unauthenticated, customer, mismatched identity and cross-origin writes before data access', async () => {
  for (const auth of [{ error: 'Sign in', status: 401 }, { user: { id: user, email_confirmed_at: 'yes' }, profile: { id: user, role: 'client' } }, { user: { id: user, email_confirmed_at: 'yes' }, profile: { id: org, role: 'admin' } }]) {
    const h = harness({ auth }); const response = await h.handlers.POST(req(payload)); assert.ok([401,403].includes(response.status)); assert.equal(h.calls.length, 0)
  }
  const h = harness(); assert.equal((await h.handlers.POST(req(payload, 'https://foreign.example'))).status, 403); assert.equal(h.calls.length, 0)
})

test('foreign organization targets and unconfigured connection never dispatch or insert a binding', async () => {
  for (const [options, status] of [[{ wrongOrg: true },403],[{ configured: false },409]]) {
    const h = harness(options); assert.equal((await h.handlers.POST(req(payload))).status, status); assert.equal(h.providerCalls.length, 0); assert.equal(h.mutations.length, 0)
  }
})

test('an offline or mismatched live provider identity cannot be bound', async () => {
  for (const options of [{ offline: true },{ wrongCatalog: true }]) {
    const h = harness(options); assert.equal((await h.handlers.POST(req(payload))).status, 409); assert.equal(h.mutations.length, 0)
  }
})

test('invalid exact-content authorization does not insert, valid authorization binds without returning content', async () => {
  const h = harness(), changed = structuredClone(payload); changed.runbookConfig.managed_file_restore.expectedContent += 'changed'
  assert.equal((await h.handlers.POST(req(changed))).status, 400); assert.equal(h.mutations.length, 0)
  const response = await h.handlers.POST(req(payload)); assert.equal(response.status, 200)
  const result = await response.json(); assert.equal(result.binding.pcDeviceId, pcDevice); assert.equal(result.binding.deviceId, device)
  assert.doesNotMatch(JSON.stringify(result), /expectedContent|healthy|config\.json|runbook_config/)
  assert.equal(h.mutations.length, 1); assert.equal(h.mutations[0].approved_by, user)
})

test('stable binding request replays without another enrollment and rejects changed authorization', async () => {
  const h = harness(); assert.equal((await h.handlers.POST(req(payload))).status, 200)
  const calls = h.providerCalls.length
  assert.equal((await h.handlers.POST(req(payload))).status, 200); assert.equal(h.providerCalls.length, calls); assert.equal(h.mutations.length, 1)
  assert.equal((await h.handlers.POST(req({ ...payload, scopeEvidence: 'A different scope that must not replace the original authorization.' }))).status, 409)
  assert.equal(h.mutations.length, 1)
})

test('revoke is idempotent and retains the original authorization evidence', async () => {
  const h = harness(); await h.handlers.POST(req(payload))
  const body = { action: 'revoke', bindingId: requestId }
  const response = await h.handlers.POST(req(body)); assert.equal(response.status, 200)
  const result = await response.json(); assert.equal(result.binding.revokedAt, new Date(now).toISOString()); assert.equal(result.binding.scopeEvidence, payload.scopeEvidence)
  assert.equal((await h.handlers.POST(req(body))).status, 200); assert.equal(h.mutations.length, 2)
})
