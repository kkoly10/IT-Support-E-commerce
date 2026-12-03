// Browser recovery only. Identity, signer authority, terms and transitions
// are always rechecked by the authenticated activation API.
const ACTIONS = new Set(['offer', 'accept', 'decline', 'withdraw', 'record_agreement', 'record_payment', 'verify_check', 'complete_setup'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function activationStorageKey(scope) {
  if (!scope || !['admin', 'client'].includes(scope.audience) || !scope.viewerId || !scope.organizationId) {
    throw new Error('Reload your account before saving this offer change.')
  }
  return `kocre:activation-request:v1:${scope.audience}:${scope.viewerId}:${scope.organizationId}`
}

function validSnapshot(value, scope) {
  return value?.version === 1 && value.viewerId === scope.viewerId && value.organizationId === scope.organizationId &&
    value.audience === scope.audience && value.request && typeof value.request === 'object' && !Array.isArray(value.request) &&
    ACTIONS.has(value.request.action) && UUID.test(value.request.requestId || '') &&
    (!value.request.organizationId || value.request.organizationId === scope.organizationId)
}

export function readPendingActivation(storage, scope) {
  const raw = storage.getItem(activationStorageKey(scope))
  if (!raw) return null
  let snapshot
  try { snapshot = JSON.parse(raw) } catch { throw new Error('The saved offer change could not be read. Contact Kocre before submitting another change.') }
  if (!validSnapshot(snapshot, scope)) throw new Error('The saved offer change does not match this account. Contact Kocre before submitting another change.')
  return snapshot.request
}

export function savePendingActivation(storage, scope, request) {
  const snapshot = { version: 1, ...scope, request }
  if (!validSnapshot(snapshot, scope)) throw new Error('This offer change could not be saved safely. Reload and try again.')
  const key = activationStorageKey(scope)
  const saved = storage.getItem(key)
  if (saved && JSON.stringify(readPendingActivation(storage, scope)) !== JSON.stringify(request)) {
    throw new Error('A previous offer change still needs a receipt. Retry that saved change first.')
  }
  storage.setItem(key, JSON.stringify(snapshot))
  // Do not send an irreversible choice if the browser could not retain its ID.
  if (storage.getItem(key) !== JSON.stringify(snapshot)) throw new Error('Your browser could not save this change for recovery. Nothing was sent.')
  return request
}

export function clearPendingActivation(storage, scope) {
  storage.removeItem(activationStorageKey(scope))
}

export function isDefinitiveActivationFailure(status, result) {
  return [400, 403, 404, 409, 413, 422].includes(status) && typeof result?.code === 'string' &&
    Boolean(result.code) && typeof result.error === 'string' && Boolean(result.error)
}

export function hasActivationReceipt(result, request) {
  return Boolean(result?.order?.id) && (!request.orderId || result.order.id === request.orderId) &&
    (!request.requestId || (result.accepted === true && result.requestId === request.requestId))
}

export async function activationFetch(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try { return await fetch(url, { ...options, signal: controller.signal }) }
  finally { clearTimeout(timeout) }
}
