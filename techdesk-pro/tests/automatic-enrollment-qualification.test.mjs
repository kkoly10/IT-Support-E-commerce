import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTOMATIC_QA, newAutomaticQaState, validateActivationFixture, validateAutomaticQaState,
  validateQaRequest, pendingQaRequest, validateConnectionFile, redactedComputer } from '../scripts/qualify-automatic-enrollment-customer.mjs'

const enrollmentId = 'c91b7f31-374f-4b69-8559-b29e93b557a2'
const requestId = 'c8a6b17d-7345-45b4-bafd-0fbf122dc927'
const different = 'f3c69375-f030-4ca6-88ef-d0347fdcc79a'
function registered() {
  const state = newAutomaticQaState()
  state.registrationRequest = { action: 'register', requestId, name: AUTOMATIC_QA.name,
    platform: AUTOMATIC_QA.platform, serviceOrderId: AUTOMATIC_QA.orderId }
  state.enrollmentId = enrollmentId
  return state
}
const file = () => ({ protocolVersion: 2, url: AUTOMATIC_QA.hubOrigin, invitation: 'A'.repeat(43),
  expiresAt: 10000, platform: AUTOMATIC_QA.platform, organizationId: AUTOMATIC_QA.organizationId, enrollmentId })

test('qualification requires the exact previously accepted ordinary QA identity and order', () => {
  const fixture = { task: AUTOMATIC_QA.activationTask, project: AUTOMATIC_QA.project,
    email: AUTOMATIC_QA.email, userId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId,
    orderId: AUTOMATIC_QA.orderId, password: 'private-fixture-password-is-never-output' }
  assert.doesNotThrow(() => validateActivationFixture(fixture))
  for (const key of ['task', 'project', 'email', 'userId', 'organizationId', 'orderId']) {
    assert.throws(() => validateActivationFixture({ ...fixture, [key]: 'different' }), /activation_fixture_identity_mismatch/)
  }
  assert.throws(() => validateActivationFixture({ ...fixture, password: null }), /activation_fixture_password_missing/)
})

test('saved registration and setup only replay the original request and target', () => {
  const state = registered()
  assert.doesNotThrow(() => validateQaRequest({ ...state.registrationRequest }, state))
  assert.throws(() => validateQaRequest({ ...state.registrationRequest, requestId: different }, state), /registration_replay_changed/)
  assert.throws(() => validateQaRequest({ ...state.registrationRequest, organizationId: different }, state), /registration_payload_mismatch/)
  state.setupRequest = { action: 'prepare_setup', requestId: different, enrollmentId }
  assert.doesNotThrow(() => validateQaRequest({ ...state.setupRequest }, state))
  assert.throws(() => validateQaRequest({ ...state.setupRequest, requestId }, state), /setup_replay_changed/)
  assert.throws(() => validateQaRequest({ ...state.setupRequest, enrollmentId: different }, state), /enrollment_target_mismatch/)
  assert.throws(() => validateQaRequest({ action: 'authorize_diagnostics', enrollmentId, requestId }, state), /unexpected_customer_action/)
  assert.throws(() => validateQaRequest({ action: 'disconnect', enrollmentId, force: true }, state), /customer_payload_mismatch/)
})

test('resumable state cannot adopt an unrecorded computer or a different account', () => {
  const state = registered()
  state.pendingRequest = { ...state.registrationRequest }
  assert.equal(validateAutomaticQaState(JSON.parse(JSON.stringify(state))).enrollmentId, enrollmentId)
  assert.throws(() => validateAutomaticQaState({ ...state, registrationRequest: null }), /saved_registration_missing/)
  assert.throws(() => validateAutomaticQaState({ ...state, userId: different }), /saved_state_identity_mismatch/)
  assert.throws(() => validateAutomaticQaState({ ...state, invitation: 'secret' }), /saved_state_shape_mismatch/)
  assert.throws(() => validateAutomaticQaState({ ...state, pendingRequest: { action: 'disconnect', enrollmentId: different } }), /enrollment_target_mismatch/)
})

test('disconnect can fence obsolete or unknown setup without replaying it, while an unknown registration retains its original UUID', () => {
  const state = registered()
  state.setupRequest = { action: 'prepare_setup', requestId: different, enrollmentId }
  state.pendingRequest = { ...state.setupRequest }
  assert.deepEqual(pendingQaRequest('prepare', state), state.setupRequest)
  assert.deepEqual(pendingQaRequest('inspect', state), state.setupRequest)
  assert.deepEqual(pendingQaRequest('disconnect', state), { action: 'disconnect', enrollmentId })
  assert.equal(state.setupRequest.requestId, different)
  assert.equal(state.registrationRequest.requestId, requestId)
  const unknown = newAutomaticQaState()
  unknown.registrationRequest = state.registrationRequest
  unknown.pendingRequest = { ...state.registrationRequest }
  assert.deepEqual(pendingQaRequest('disconnect', unknown), state.registrationRequest)
})

test('connection file is exact protocol, canonical hub and immutable enrollment; expiry does not rotate on retry', () => {
  const state = registered()
  assert.doesNotThrow(() => validateConnectionFile(file(), state, { now: 5000 }))
  for (const patch of [{ url: 'https://other.example' }, { organizationId: different }, { enrollmentId: different },
    { platform: 'win32' }, { protocolVersion: 1 }, { invitation: 'A'.repeat(42) }, { extra: true }, { expiresAt: 5000 }]) {
    assert.throws(() => validateConnectionFile({ ...file(), ...patch }, state, { now: 5000 }), /connection_file_identity_or_expiry_invalid/)
  }
  state.connection = { filename: 'connection.pcdevice', sha256: 'a'.repeat(64), expiresAt: 10000, savedAt: new Date().toISOString() }
  assert.throws(() => validateConnectionFile({ ...file(), expiresAt: 11000 }, state, { now: 5000 }), /connection_file_immutable_expiry_changed/)
  assert.doesNotThrow(() => validateConnectionFile(file(), state, { now: 20000, requireLive: false }))
})

test('evidence records identity, grant and support separately without provider or connection secrets', () => {
  const secret = 'private-do-not-print'
  const result = redactedComputer({ id: enrollmentId, deviceId: different, status: 'verified', verificationSource: 'hub_enrollment',
    invitation: secret, pc_device_id: secret, provider_status: { private: secret },
    setup: { phase: 'verified', invitation: secret, runtime: { available: false }, grant: { state: 'none', expiresAt: null, secret } },
    connection: { state: 'online', checkedAt: '2026-12-03T12:00:00Z' },
    support: { state: 'unavailable', runbooks: [], evidence: secret } })
  assert.equal(result.connectionState, 'online')
  assert.equal(result.grantState, 'none')
  assert.equal(result.supportState, 'unavailable')
  assert.equal(result.verificationSource, 'hub_enrollment')
  assert.equal(JSON.stringify(result).includes(secret), false)
})
