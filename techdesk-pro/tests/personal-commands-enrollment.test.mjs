import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createPersonalCommandsEnrollmentClient, enrollmentInvitation, invitationHash, validateEnrollmentStatus, DIAGNOSTIC_POLICY } from '../lib/technician/personal-commands-enrollment.js'
import { PersonalCommandsError } from '../lib/technician/personal-commands.js'

const organizationId = randomUUID(), enrollmentId = randomUUID(), deviceId = randomUUID(), requestId = randomUUID()
const integrationId = 'kocre-qualification', token = 'pci_v1_' + Buffer.alloc(32, 37).toString('base64url')
const secret = Buffer.alloc(32, 82).toString('base64url'), now = Date.now()
const issued = { requestId, organizationId, enrollmentId, invitationHash: invitationHash(enrollmentInvitation({ organizationId, enrollmentId }, secret)), label: 'Qualification computer', platform: 'win32', expiresAt: now + 86400000 }
function status(extra = {}) {
  return { version: 1, integrationId, organizationId, enrollmentId, issueRequestId: requestId,
    invitationHash: issued.invitationHash, label: issued.label, platform: issued.platform, expiresAt: issued.expiresAt,
    createdAt: now, consumedAt: null, revokedAt: null, phase: 'invited', device: null,
    grant: { policyId: null, revision: 0, expiresAt: null, revokedAt: null, active: false }, ...extra }
}
const grantExpires = now + 3600000
const consumed = () => status({ phase: 'consumed', consumedAt: now + 1,
  device: { id: deviceId, platform: 'win32', label: issued.label, hostname: 'qa.test', status: 'online', lastSeen: now + 2, capabilities: [] },
  grant: { policyId: DIAGNOSTIC_POLICY, revision: 1, expiresAt: grantExpires, revokedAt: null, active: true } })
const binding = () => ({ organization_id: organizationId, pc_device_id: deviceId, provider_kind: 'integration', provider_enrollment_id: enrollmentId,
  provider_integration_id: integrationId, provider_grant_revision: 1, expires_at: new Date(grantExpires).toISOString(), approved_runbooks: ['health_diagnostics'] })
function harness(respond) {
  const calls = []
  const client = createPersonalCommandsEnrollmentClient({ origin: 'https://hub.example.test', token, integrationId,
    fetchImpl: async (url, options) => {
      const call = { url, ...options, body: JSON.parse(options.body) }; calls.push(call)
      const result = await respond(call)
      return result instanceof Response ? result : Response.json(result)
    } })
  return { client, calls }
}
function catalog() {
  return { device: consumed().device, catalogSource: 'DEVICE_ANNOUNCEMENT', catalogSha256: 'a'.repeat(64),
    tools: ['system.health', 'system.info'].map(name => ({ name, inputSchema: { type: 'object', properties: {}, additionalProperties: false } })),
    serviceScope: { grantId: `kocre:${integrationId}:${enrollmentId}`, organizationId, enrollmentId, deviceId, policyId: DIAGNOSTIC_POLICY,
      revision: 1, expiresAt: new Date(grantExpires).toISOString(), toolNames: ['system.health', 'system.info'] } }
}

test('invitation is stable, tenant-bound and dependent on a private 32-byte key', () => {
  const a = enrollmentInvitation({ organizationId, enrollmentId }, secret)
  assert.match(a, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(enrollmentInvitation({ organizationId, enrollmentId }, secret), a)
  assert.notEqual(enrollmentInvitation({ organizationId: randomUUID(), enrollmentId }, secret), a)
  assert.notEqual(enrollmentInvitation({ organizationId, enrollmentId: randomUUID() }, secret), a)
  for (const bad of ['', 'short', 'A'.repeat(44)]) assert.throws(() => enrollmentInvitation({ organizationId, enrollmentId }, bad))
})

test('integration config refuses owner/static tokens, dirty origins and an invalid integration namespace', () => {
  const config = { origin: 'https://hub.example.test', token, integrationId }
  for (const extra of [{ token: 'pcs_v1_' + 'A'.repeat(43) }, { token: 'owner-secret' }, { origin: 'http://hub.example.test' },
    { origin: 'https://hub.example.test/path' }, { origin: 'https://person:secret@hub.example.test' }, { integrationId: 'Kocre:owner' }]) {
    assert.throws(() => createPersonalCommandsEnrollmentClient({ ...config, ...extra }))
  }
})

test('issue sends the immutable digest and exact context; neither backend secret enters the body', async () => {
  const { client, calls } = harness(() => status())
  assert.deepEqual(await client.issue(issued), status())
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://hub.example.test/integrations/enrollments/issue')
  assert.deepEqual(calls[0].body, issued)
  assert.equal(calls[0].headers.authorization, `Bearer ${token}`)
  assert.equal(calls[0].redirect, 'error'); assert.equal(calls[0].cache, 'no-store')
  assert.ok(!JSON.stringify(calls[0].body).includes(token)); assert.ok(!JSON.stringify(calls[0].body).includes(secret))
  assert.ok(!JSON.stringify(calls[0].body).includes(enrollmentInvitation({ organizationId, enrollmentId }, secret)))
})

test('wrong organization, issue identity, hash, expiry, device platform and malformed phases cannot become proofs', () => {
  for (const changed of [{ organizationId: randomUUID() }, { enrollmentId: randomUUID() }, { integrationId: 'other' }, { issueRequestId: randomUUID() },
    { invitationHash: '0'.repeat(64) }, { expiresAt: issued.expiresAt + 1 }, { phase: 'consumed' }, { grant: null }]) {
    assert.throws(() => validateEnrollmentStatus(status(changed), { ...issued, integrationId }), { code: 'PC_ENROLLMENT_PROOF_INVALID' })
  }
  const value = consumed(); value.device.platform = 'darwin'
  assert.throws(() => validateEnrollmentStatus(value, { ...issued, integrationId }), { code: 'PC_ENROLLMENT_PROOF_INVALID' })
})

test('pre-issue revoke requires an exact identity and completely null invitation metadata', async () => {
  const tombstone = status({ phase: 'revoked', issueRequestId: null, invitationHash: null, label: null, platform: null,
    expiresAt: null, revokedAt: now + 10, grant: { policyId: null, revision: 1, expiresAt: null, revokedAt: now + 10, active: false } })
  const { client } = harness(() => tombstone)
  assert.equal((await client.revoke({ organizationId, enrollmentId, requestId: randomUUID() })).phase, 'revoked')
  assert.throws(() => validateEnrollmentStatus({ ...tombstone, organizationId: randomUUID() }, { organizationId, enrollmentId, integrationId }))
  assert.throws(() => validateEnrollmentStatus({ ...tombstone, invitationHash: issued.invitationHash }, { organizationId, enrollmentId, integrationId }))
})

test('grant request IDs and expiry are independent of immutable invitation identity', async () => {
  const grantRequest = randomUUID(), { client, calls } = harness(() => consumed())
  const result = await client.grant({ requestId: grantRequest, organizationId, enrollmentId, deviceId, policyId: DIAGNOSTIC_POLICY, expectedRevision: 0, expiresAt: grantExpires })
  assert.equal(result.issueRequestId, requestId)
  assert.equal(calls[0].body.requestId, grantRequest)
  assert.equal(calls[0].body.expiresAt, grantExpires)
})

test('worker adapter exposes one exact granted target and refuses broad native capabilities or substituted scope', async () => {
  const { client, calls } = harness(call => call.url.endsWith('/status') ? consumed() : catalog())
  const pc = client.forBinding(binding())
  const devices = await pc.listDevices(); assert.equal(devices.length, 1); assert.equal(devices[0].id, deviceId)
  assert.equal((await pc.capabilities(deviceId)).tools.length, 2)
  assert.ok(calls.every(call => call.body.organizationId === organizationId && call.body.enrollmentId === enrollmentId))
  await assert.rejects(pc.capabilities(randomUUID()), { code: 'PC_IDENTITY_INVALID' })
  assert.equal(calls.length, 2)
  for (const change of [c => { c.tools.push({ name: 'process.exec', inputSchema: { type: 'object' } }) }, c => { c.serviceScope.enrollmentId = randomUUID() },
    c => { c.serviceScope.revision = 2 }, c => { c.serviceScope.expiresAt = new Date(grantExpires + 1).toISOString() }]) {
    const c = catalog(); change(c)
    await assert.rejects(harness(() => c).client.forBinding(binding()).capabilities(deviceId), { code: 'PC_CATALOG_UNVERIFIED' })
  }
})

test('renewed, revoked, or wrong-device grants fail before execution', async () => {
  for (const change of [s => { s.grant.revision++ }, s => { s.grant.active = false }, s => { s.device.id = randomUUID() }, s => { s.grant.expiresAt++ }]) {
    const s = consumed(); change(s)
    await assert.rejects(harness(() => s).client.forBinding(binding()).listDevices(), { code: 'INTEGRATION_GRANT_REQUIRED' })
  }
})

test('calls enforce the two exact empty-argument tools and keep durable receipt identity', async () => {
  const nativeRequest = randomUUID()
  const { client, calls } = harness(call => call.url.endsWith('/receipt')
    ? { state: 'completed', requestId: nativeRequest, deviceId, result: { ok: true } }
    : { requestState: 'completed', requestId: nativeRequest, deviceId, ok: true })
  const pc = client.forBinding(binding())
  for (const input of [{ deviceId: randomUUID(), requestId: nativeRequest, tool: 'system.health', args: {} },
    { deviceId, requestId: nativeRequest, tool: 'process.exec', args: {} }, { deviceId, requestId: nativeRequest, tool: 'system.info', args: { arbitrary: true } }]) {
    await assert.rejects(pc.call(input))
  }
  assert.equal(calls.length, 0)
  assert.equal((await pc.call({ deviceId, requestId: nativeRequest, tool: 'system.health', args: {} })).state, 'completed')
  const recovered = await pc.receipt({ deviceId, requestId: nativeRequest })
  assert.deepEqual(recovered.result, { ok: true }); assert.equal(recovered.requestId, nativeRequest)
  assert.equal(calls.length, 2); assert.ok(!Object.hasOwn(calls[0].body, 'principal'))
})

test('lost or invalid call responses retain uncertainty and never resubmit', async () => {
  for (const respond of [() => { throw new Error('PRIVATE_NETWORK_DETAIL') }, () => new Response('{broken'),
    () => ({ requestState: 'completed', requestId: randomUUID(), deviceId, ok: true }), () => new Response('x'.repeat(1024 * 1024 + 1))]) {
    const { client, calls } = harness(respond)
    await assert.rejects(client.forBinding(binding()).call({ deviceId, requestId: randomUUID(), tool: 'system.info', args: {} }), error => {
      assert.ok(error instanceof PersonalCommandsError); assert.equal(error.effectOutcome, 'unknown')
      assert.doesNotMatch(error.message, /PRIVATE_NETWORK_DETAIL/); return true
    })
    assert.equal(calls.length, 1)
  }
})

test('terminal integration refusals establish no effect while database uncertainty is retained', async () => {
  for (const [code, effectOutcome, expected] of [['INTEGRATION_ENROLLMENT_REVOKED', 'not_started', 'not_started'], ['CONNECTION_DATABASE_TIMEOUT', 'unknown', 'unknown']]) {
    const { client } = harness(() => Response.json({ error: { code, message: 'PRIVATE_DETAIL' }, effectOutcome }, { status: 503 }))
    await assert.rejects(client.forBinding(binding()).call({ deviceId, requestId: randomUUID(), tool: 'system.health', args: {} }), error => {
      assert.equal(error.code, code); assert.equal(error.effectOutcome, expected); assert.doesNotMatch(error.message, /PRIVATE_DETAIL/); return true
    })
  }
})
