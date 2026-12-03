import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, symlink, link, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AUTOMATIC_QA, newAutomaticQaState } from '../scripts/qualify-automatic-enrollment-customer.mjs'
import { OPERATOR_QA, validateOperatorCredentials, newOperatorRequest, validateOperatorRequest, validateOperatorSnapshot,
  operatorAuthorizationDecision, boundedOperatorProvider, validatePrivatePath } from '../scripts/qualify-automatic-enrollment-operator.mjs'

const now = Date.parse('2026-12-03T15:00:00.000Z')
const expiry = now + OPERATOR_QA.lifetimeMs
const id = '597ccf8d-8260-4f49-9df3-a27127ca2f1a'
const alternate = 'fe9c56d8-5295-487e-bf63-e0dd471df29c'
const credentials = () => ({ version: 1, task: OPERATOR_QA.task, origin: AUTOMATIC_QA.hubOrigin,
  integrationId: AUTOMATIC_QA.integrationId, token: 'pci_v1_' + 'A'.repeat(43), enrollmentSecret: 'B'.repeat(43),
  expiresAt: new Date(expiry + 86400000).toISOString(), operationId: id })
function fixture() {
  const state = newAutomaticQaState()
  state.enrollmentId = OPERATOR_QA.enrollmentId; state.deviceId = OPERATOR_QA.deviceId
  state.registrationRequest = { action: 'register', requestId: state.enrollmentId, name: AUTOMATIC_QA.name,
    platform: 'darwin', serviceOrderId: AUTOMATIC_QA.orderId }
  state.setupRequest = { action: 'prepare_setup', requestId: id, enrollmentId: state.enrollmentId }
  const operation = { enrollment_id: state.enrollmentId, organization_id: AUTOMATIC_QA.organizationId,
    integration_id: AUTOMATIC_QA.integrationId, desired_state: 'active', phase: 'consumed', invitation_hash: 'a'.repeat(64),
    request_id: id, provider_revision: 0, provider_status: { phase: 'consumed', device: { id: OPERATOR_QA.pcDeviceId } } }
  const snapshot = {
    actor: { id: OPERATOR_QA.actorId, full_name: OPERATOR_QA.actorName, role: 'admin' },
    customer: { id: AUTOMATIC_QA.userId, role: 'client', organization_id: AUTOMATIC_QA.organizationId },
    organization: { id: AUTOMATIC_QA.organizationId, is_internal_test: true, client_status: 'active', support_ready: false },
    order: { id: AUTOMATIC_QA.orderId, organization_id: AUTOMATIC_QA.organizationId, status: 'active', is_internal_test: true,
      activation_mode: 'acceptance', accepted_by: AUTOMATIC_QA.userId, authorized_signer_user_id: AUTOMATIC_QA.userId,
      setup_completed_at: null, payment_verified_at: null, agreement_verified_at: null },
    enrollment: { id: state.enrollmentId, organization_id: AUTOMATIC_QA.organizationId, device_id: state.deviceId,
      requested_by: AUTOMATIC_QA.userId, name: AUTOMATIC_QA.name, platform: 'darwin', basis: 'service_order',
      service_order_id: AUTOMATIC_QA.orderId, status: 'verified', verification_source: 'hub_enrollment', verified_by: null,
      verified_at: '2026-12-03T14:59:00.123+00:00', revoked_at: null, pc_device_id: OPERATOR_QA.pcDeviceId,
      verification_receipt: { organizationId: AUTOMATIC_QA.organizationId, enrollmentId: state.enrollmentId,
        deviceId: OPERATOR_QA.pcDeviceId, integrationId: AUTOMATIC_QA.integrationId, invitationHash: operation.invitation_hash } },
    operation, device: { id: state.deviceId, organization_id: AUTOMATIC_QA.organizationId }, authorizations: [], bindings: [],
  }
  const status = { phase: 'consumed', device: { id: OPERATOR_QA.pcDeviceId, status: 'offline' },
    grant: { active: false, revision: 0, policyId: null, expiresAt: null, revokedAt: null } }
  const request = newOperatorRequest(state, validateOperatorCredentials(credentials(), now), OPERATOR_QA.pcDeviceId, 0, now, alternate)
  return { state, snapshot, status, request }
}
function confirmed() {
  const result = fixture(), { request, status, snapshot } = result
  const a = { id: request.requestId, enrollment_id: request.enrollmentId, organization_id: request.organizationId,
    requested_by: request.actorId, scope_kind: 'operator', service_order_id: null, scope_evidence: request.scopeEvidence,
    policy_id: request.policyId, expected_revision: 0, expires_at: new Date(expiry).toISOString(),
    created_at: new Date(now).toISOString(), confirmed_at: new Date(now + 1000).toISOString(),
    binding_id: id, cancelled_at: null, closure_reason: null }
  const b = { id, organization_id: request.organizationId, device_id: request.deviceId, pc_device_id: request.pcDeviceId,
    provider_kind: 'integration', provider_enrollment_id: request.enrollmentId, provider_integration_id: request.integrationId,
    provider_grant_revision: 1, approved_by: request.actorId, scope_kind: 'operator', service_order_id: null,
    scope_evidence: request.scopeEvidence, revoked_at: null, expires_at: a.expires_at,
    approved_runbooks: ['health_diagnostics'], runbook_config: {} }
  snapshot.authorizations = [a]; snapshot.bindings = [b]
  status.grant = { active: true, revision: 1, policyId: request.policyId, expiresAt: expiry, revokedAt: null }
  return { ...result, authorization: a, binding: b }
}

test('operator fixture requires the actual admin, exact local/PC identities and unchanged internal-test readiness', () => {
  const { state, snapshot } = fixture()
  assert.doesNotThrow(() => validateOperatorSnapshot(snapshot, state))
  for (const mutate of [s => { s.actor.role = 'client' }, s => { s.actor.full_name = 'Someone else' },
    s => { s.organization.support_ready = true }, s => { s.organization.is_internal_test = false },
    s => { s.enrollment.pc_device_id = state.deviceId }, s => { s.enrollment.verification_receipt.deviceId = state.deviceId },
    s => { s.device.organization_id = alternate }, s => { s.order.payment_verified_at = new Date(now).toISOString() }]) {
    const changed = structuredClone(snapshot); mutate(changed)
    assert.throws(() => validateOperatorSnapshot(changed, state))
  }
  assert.throws(() => validateOperatorSnapshot(snapshot, { ...state, deviceId: OPERATOR_QA.pcDeviceId }), /exact_live_qa_identity_required/)
})

test('private integration credential and saved request remain scoped; HMAC material is not retained', () => {
  const { state, request } = fixture(), parsed = validateOperatorCredentials(credentials(), now)
  assert.equal(parsed.enrollmentSecret, undefined)
  assert.doesNotThrow(() => validateOperatorRequest(request, state, parsed, OPERATOR_QA.pcDeviceId))
  for (const patch of [{ task: 'wrong' }, { origin: 'https://other.example' }, { token: 'pcs_v1_' + 'A'.repeat(43) },
    { operationId: 'wrong' }, { expiresAt: new Date(now).toISOString() }]) {
    assert.throws(() => validateOperatorCredentials({ ...credentials(), ...patch }, now), /operator_integration_credential_identity_or_expiry_invalid/)
  }
  for (const patch of [{ pcDeviceId: state.deviceId }, { actorId: alternate }, { scopeEvidence: 'new evidence' },
    { expectedRevision: 1 }, { scopeKind: 'service_order' }]) assert.throws(() => validateOperatorRequest({ ...request, ...patch }, state, parsed, OPERATOR_QA.pcDeviceId))
})

test('one saved authorization recovers a lost grant; confirmed or expired approval cannot silently become a new grant', () => {
  const fresh = fixture()
  assert.equal(operatorAuthorizationDecision({ request: null, authorization: null, bindings: [], status: fresh.status, now }), 'new')
  assert.equal(operatorAuthorizationDecision({ request: fresh.request, authorization: null, bindings: [], status: fresh.status, now }), 'authorize')
  const done = confirmed()
  assert.equal(operatorAuthorizationDecision({ request: done.request, authorization: done.authorization, bindings: [done.binding], status: done.status, now }), 'confirmed')
  const pending = { ...done.authorization, confirmed_at: null, binding_id: null }
  assert.equal(operatorAuthorizationDecision({ request: done.request, authorization: pending, bindings: [], status: done.status, now }), 'authorize')
  assert.throws(() => operatorAuthorizationDecision({ request: null, authorization: done.authorization, bindings: [done.binding], status: done.status, now }), /existing_diagnostic_scope_requires_review/)
  assert.throws(() => operatorAuthorizationDecision({ request: done.request, authorization: done.authorization, bindings: [done.binding], status: done.status, now: expiry + 1 }), /expired_no_renewal/)
  assert.throws(() => operatorAuthorizationDecision({ request: done.request, authorization: { ...pending, cancelled_at: new Date(now).toISOString(), closure_reason: 'superseded' }, bindings: [], status: done.status, now }), /closed_no_renewal/)
  assert.throws(() => operatorAuthorizationDecision({ request: fresh.request, authorization: null, bindings: [], status: fresh.status, now: expiry + 1 }), /intent_expired_no_renewal/)
})

test('bounded provider cannot broaden target, policy, UUID, grant revision or expiry during a race', async () => {
  const { request, status } = fixture(), calls = []
  const provider = boundedOperatorProvider({ origin: AUTOMATIC_QA.hubOrigin, integrationId: AUTOMATIC_QA.integrationId,
    status: async () => status, grant: async input => { calls.push(input); return status } }, request, credentials().expiresAt, () => now)
  const payload = { organizationId: request.organizationId, enrollmentId: request.enrollmentId, deviceId: request.pcDeviceId,
    requestId: request.requestId, policyId: request.policyId, expectedRevision: 0, expiresAt: expiry }
  await provider.grant(payload)
  for (const patch of [{ organizationId: alternate }, { enrollmentId: alternate }, { deviceId: request.deviceId },
    { requestId: id }, { policyId: 'all-tools' }, { expectedRevision: 1 }, { expiresAt: expiry + 31000 }]) {
    await assert.rejects(provider.grant({ ...payload, ...patch }), /operator_grant_outside_saved_scope/)
  }
  assert.equal(calls.length, 1)
  assert.equal((await provider.status({ organizationId: request.organizationId, enrollmentId: request.enrollmentId })).device.status, 'offline')
  await assert.rejects(provider.status({ organizationId: alternate, enrollmentId: request.enrollmentId }), /operator_status_target_changed/)
})

test('private path guard requires owner 0700/0600 and rejects symlink, hardlink and lexical aliases', async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'kocre-operator-guard-'))
  try {
    await chmod(root, 0o700)
    const filename = path.join(root, 'private.json')
    await writeFile(filename, '{}', { mode: 0o600 })
    assert.equal(await validatePrivatePath(root, 'directory'), true)
    assert.equal(await validatePrivatePath(filename), true)
    await chmod(filename, 0o644)
    await assert.rejects(validatePrivatePath(filename), /owner_mode_or_alias_invalid/)
    await chmod(filename, 0o600)
    const alias = path.join(root, 'alias.json'); await symlink(filename, alias)
    await assert.rejects(validatePrivatePath(alias), /owner_mode_or_alias_invalid/)
    const hard = path.join(root, 'hard.json'); await link(filename, hard)
    await assert.rejects(validatePrivatePath(hard), /owner_mode_or_alias_invalid/)
    await assert.rejects(validatePrivatePath(root + '/./private.json'), /operator_private_path_alias/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
