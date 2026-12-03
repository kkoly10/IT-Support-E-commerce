import test from 'node:test'
import assert from 'node:assert/strict'
import { activationStorageKey, clearPendingActivation, hasActivationReceipt, isDefinitiveActivationFailure, readPendingActivation, savePendingActivation } from '../lib/activation-request-client.mjs'

const scope = { audience: 'client', viewerId: 'viewer-a', organizationId: 'org-a' }
const request = { action: 'accept', requestId: '11111111-1111-4111-a111-111111111111', orderId: 'order-a', expectedRevision: 1, acceptedName: 'Alex', acknowledged: true, termsVersion: 'offer-terms-v1', termsHash: 'terms-a', offerHash: 'offer-a' }
function storage() {
  const values = new Map()
  return { getItem: (key) => values.get(key) || null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) }
}

test('unknown acceptance survives reload with exact name, terms, offer and request ID', () => {
  const saved = storage()
  savePendingActivation(saved, scope, request)
  const reloaded = readPendingActivation(saved, scope)
  assert.deepEqual(reloaded, request)
  assert.deepEqual(savePendingActivation(saved, scope, reloaded), request)
  assert.throws(() => savePendingActivation(saved, scope, { ...request, termsHash: 'different-terms' }), /previous offer change/)
  clearPendingActivation(saved, scope)
  assert.equal(readPendingActivation(saved, scope), null)
})

test('pending changes are isolated by authenticated viewer, organization and audience', () => {
  const saved = storage()
  savePendingActivation(saved, scope, request)
  for (const other of [{ ...scope, viewerId: 'viewer-b' }, { ...scope, organizationId: 'org-b' }, { ...scope, audience: 'admin' }]) {
    assert.equal(readPendingActivation(saved, other), null)
  }
  saved.setItem(activationStorageKey({ ...scope, viewerId: 'viewer-b' }), saved.getItem(activationStorageKey(scope)))
  assert.throws(() => readPendingActivation(saved, { ...scope, viewerId: 'viewer-b' }), /does not match/)
})

test('storage failure or damaged saved request aborts before dispatch instead of silently replacing it', () => {
  const saved = storage()
  saved.setItem(activationStorageKey(scope), '{damaged')
  assert.throws(() => readPendingActivation(saved, scope), /could not be read/)
  assert.throws(() => savePendingActivation({ getItem: () => null, setItem: () => {} }, scope, request), /Nothing was sent/)
})

test('only explicit terminal rejection or exact committed receipt releases recovery state', () => {
  const error = { code: 'activation_rejected', error: 'This offer changed.' }
  for (const status of [401, 408, 429, 500, 503]) assert.equal(isDefinitiveActivationFailure(status, error), false)
  for (const status of [400, 403, 404, 409, 413, 422]) assert.equal(isDefinitiveActivationFailure(status, error), true)
  assert.equal(isDefinitiveActivationFailure(413, { code: 'activation_request_too_large', error: 'The request exceeds the permitted size.' }), true)
  assert.equal(isDefinitiveActivationFailure(413, { error: 'Proxy response without a known rejection code' }), false)
  assert.equal(isDefinitiveActivationFailure(409, { error: 'Proxy response without receipt' }), false)
  assert.equal(hasActivationReceipt({ accepted: true, requestId: request.requestId, order: { id: 'order-a' } }, request), true)
  assert.equal(hasActivationReceipt({ accepted: true, requestId: 'different', order: { id: 'order-a' } }, request), false)
  assert.equal(hasActivationReceipt({ accepted: true, requestId: request.requestId, order: { id: 'order-b' } }, request), false)
  assert.equal(hasActivationReceipt({ order: { id: 'order-a' } }, request), false)
})
