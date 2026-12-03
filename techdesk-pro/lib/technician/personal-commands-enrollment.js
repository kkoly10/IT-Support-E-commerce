import { createHash, createHmac } from 'node:crypto'
import { PersonalCommandsError, PC_REFUSAL_CODES } from './personal-commands.js'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const HASH = /^[a-f0-9]{64}$/
const INTEGRATION = /^[a-z0-9][a-z0-9_-]{0,79}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const timestamp = value => Number.isSafeInteger(value) && value > 0
const fail = (code, context = {}) => { throw new PersonalCommandsError(code, context) }
export const DIAGNOSTIC_POLICY = 'kocre-health-diagnostics-v1'
export const ENROLLMENT_REFUSALS = new Set([
  'INTEGRATION_INPUT_INVALID', 'INTEGRATION_SCOPE_DENIED', 'INTEGRATION_ENROLLMENT_UNKNOWN',
  'INTEGRATION_REQUEST_CONFLICT', 'INTEGRATION_ENROLLMENT_CONFLICT', 'INTEGRATION_ENROLLMENT_REVOKED',
  'INTEGRATION_REVISION_CONFLICT', 'INTEGRATION_GRANT_REQUIRED', 'INTEGRATION_GRANT_EXPIRED',
  'INTEGRATION_INVITATION_MISMATCH', 'INTEGRATION_AUTHENTICATION_REQUIRED',
])

function origin(value) {
  let url
  try { url = new URL(value) } catch { fail('PC_ENROLLMENT_NOT_CONFIGURED') }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    url.hostname === 'localhost' || /^(?:127\.|0\.|\[?::1\]?$)/.test(url.hostname)) fail('PC_ORIGIN_INVALID')
  return url.origin
}
function identity(value) {
  if (!object(value) || !UUID.test(value.organizationId || '') || !UUID.test(value.enrollmentId || '')) fail('PC_IDENTITY_INVALID')
}
function deviceIdentity(deviceId) { if (!UUID.test(deviceId || '')) fail('PC_IDENTITY_INVALID') }

/** Only a deterministic, single-enrollment secret reaches the setup file. The
 * separate HMAC key stays on Kocre's server and must survive pending setups. */
export function enrollmentInvitation({ organizationId, enrollmentId }, secret = process.env.KOCRE_PC_ENROLLMENT_SECRET) {
  identity({ organizationId, enrollmentId })
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret) || Buffer.from(secret, 'base64url').length !== 32) fail('PC_ENROLLMENT_NOT_CONFIGURED')
  return createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(`kocre:managed-enrollment:v2\n${organizationId}\n${enrollmentId}`).digest('base64url')
}
export const invitationHash = value => createHash('sha256').update(value, 'utf8').digest('hex')

export function validateEnrollmentStatus(value, expected, { allowTombstone = true } = {}) {
  identity(expected)
  const stage = 'enrollment_status'
  if (!object(value) || value.version !== 1 || value.integrationId !== expected.integrationId ||
    value.organizationId !== expected.organizationId || value.enrollmentId !== expected.enrollmentId ||
    !['invited', 'consumed', 'expired', 'revoked'].includes(value.phase) || !timestamp(value.createdAt) ||
    !object(value.grant) || !Number.isSafeInteger(value.grant.revision) || value.grant.revision < 0 ||
    typeof value.grant.active !== 'boolean' || ![null, DIAGNOSTIC_POLICY].includes(value.grant.policyId) ||
    value.grant.expiresAt !== null && !timestamp(value.grant.expiresAt) ||
    value.grant.revokedAt !== null && !timestamp(value.grant.revokedAt)) fail('PC_ENROLLMENT_PROOF_INVALID', { stage })
  const tombstone = value.phase === 'revoked' && value.issueRequestId === null
  if (tombstone) {
    if (!allowTombstone || ['invitationHash', 'label', 'platform', 'expiresAt', 'consumedAt', 'device'].some(key => value[key] !== null)) fail('PC_ENROLLMENT_PROOF_INVALID', { stage })
  } else if (!UUID.test(value.issueRequestId || '') || !HASH.test(value.invitationHash || '') ||
    !['win32', 'darwin'].includes(value.platform) || typeof value.label !== 'string' || value.label.length < 1 || value.label.length > 80 ||
    !timestamp(value.expiresAt) || value.consumedAt !== null && !timestamp(value.consumedAt) ||
    expected.requestId !== undefined && value.issueRequestId !== expected.requestId ||
    expected.invitationHash !== undefined && value.invitationHash !== expected.invitationHash ||
    expected.platform !== undefined && value.platform !== expected.platform ||
    expected.label !== undefined && value.label !== expected.label ||
    expected.expiresAt !== undefined && value.expiresAt !== expected.expiresAt) fail('PC_ENROLLMENT_PROOF_INVALID', { stage })
  if (value.device !== null && (!object(value.device) || !UUID.test(value.device.id || '') || value.device.platform !== value.platform ||
    !['online', 'offline', 'revoked'].includes(value.device.status) || typeof value.device.label !== 'string' || value.device.label.length > 200 ||
    value.device.hostname !== null && (typeof value.device.hostname !== 'string' || value.device.hostname.length > 255) ||
    value.device.lastSeen !== null && !timestamp(value.device.lastSeen) || !Array.isArray(value.device.capabilities) || value.device.capabilities.length > 300)) fail('PC_ENROLLMENT_PROOF_INVALID', { stage })
  if (value.phase === 'consumed' && (!value.device || !timestamp(value.consumedAt)) ||
    ['invited', 'expired'].includes(value.phase) && (value.device !== null || value.consumedAt !== null) ||
    value.phase === 'revoked' && (!timestamp(value.revokedAt) || value.grant.active || !timestamp(value.grant.revokedAt)) ||
    value.phase !== 'revoked' && value.revokedAt !== null ||
    value.grant.active && (value.phase !== 'consumed' || value.grant.policyId !== DIAGNOSTIC_POLICY || !timestamp(value.grant.expiresAt) || value.grant.revokedAt !== null || value.grant.revision < 1)) fail('PC_ENROLLMENT_PROOF_INVALID', { stage })
  // Keep a bounded, explicit proof. Unknown provider properties are never
  // reflected into the customer response or saved as arbitrary instructions.
  return {
    version: 1, integrationId: value.integrationId, organizationId: value.organizationId, enrollmentId: value.enrollmentId,
    issueRequestId: value.issueRequestId, invitationHash: value.invitationHash, label: value.label, platform: value.platform,
    phase: value.phase, expiresAt: value.expiresAt, createdAt: value.createdAt, consumedAt: value.consumedAt, revokedAt: value.revokedAt,
    device: value.device === null ? null : {
      id: value.device.id, label: value.device.label, platform: value.device.platform, hostname: value.device.hostname,
      status: value.device.status, lastSeen: value.device.lastSeen, capabilities: value.device.capabilities.filter(item => typeof item === 'string' && item.length <= 100),
    },
    grant: { policyId: value.grant.policyId, revision: value.grant.revision, expiresAt: value.grant.expiresAt, revokedAt: value.grant.revokedAt, active: value.grant.active },
  }
}

async function boundedJson(response, context) {
  if (Number(response.headers?.get?.('content-length')) > 1024 * 1024) fail('PC_RESPONSE_TOO_LARGE', context)
  const chunks = [], reader = response.body?.getReader?.()
  let size = 0, raw
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 1024 * 1024) { await reader.cancel().catch(() => {}); fail('PC_RESPONSE_TOO_LARGE', context) }
        chunks.push(Buffer.from(value))
      }
    } finally { reader.releaseLock() }
    raw = Buffer.concat(chunks).toString('utf8')
  } else { raw = await response.text(); if (Buffer.byteLength(raw) > 1024 * 1024) fail('PC_RESPONSE_TOO_LARGE', context) }
  try { const value = JSON.parse(raw); if (object(value)) return value } catch { /* bounded public failure below */ }
  fail('PC_RESPONSE_INVALID', context)
}

function receipt(value, deviceId, requestId, call) {
  const stage = call ? 'call' : 'receipt', state = call ? value.requestState : value.state
  if (value.requestId !== requestId || value.deviceId !== undefined && value.deviceId !== deviceId ||
    !['queued', 'dispatched', 'completed', 'unknown', 'not_started'].includes(state)) fail('PC_RESPONSE_IDENTITY_MISMATCH', { stage, deviceId, requestId, effectOutcome: call ? 'unknown' : 'not_applicable' })
  let result
  if (call) { const { requestId: _r, requestState: _s, deviceId: _d, ...native } = value; result = native }
  else result = value.result
  if (state === 'completed' && !object(result) || result !== undefined && result !== null && !object(result)) fail('PC_RESPONSE_INVALID', { stage, deviceId, requestId })
  return { deviceId, requestId, state, result: result ?? null, pending: ['queued', 'dispatched'].includes(state) || result?.pending === true,
    ...(Number.isFinite(value.deadline) ? { deadline: value.deadline } : {}) }
}

export function createPersonalCommandsEnrollmentClient({
  origin: suppliedOrigin = process.env.KOCRE_PC_ORIGIN,
  token = process.env.KOCRE_PC_ENROLLMENT_TOKEN,
  integrationId = process.env.KOCRE_PC_INTEGRATION_ID,
  fetchImpl = fetch,
} = {}) {
  const base = origin(suppliedOrigin)
  if (typeof token !== 'string' || !/^pci_v1_[A-Za-z0-9_-]{43}$/.test(token) || !INTEGRATION.test(integrationId || '')) fail('PC_ENROLLMENT_NOT_CONFIGURED')
  async function request(route, payload, { stage = 'enrollment', deviceId, requestId } = {}) {
    const context = { stage, deviceId, requestId, effectOutcome: stage === 'call' || ['issue', 'grant', 'revoke'].includes(stage) ? 'unknown' : 'not_applicable' }
    let response, value
    try {
      response = await fetchImpl(base + route, { method: 'POST', redirect: 'error', cache: 'no-store',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(stage === 'call' ? 65000 : 12000) })
      value = await boundedJson(response, context)
    } catch (error) { if (error instanceof PersonalCommandsError) throw error; fail('PC_TRANSPORT_UNAVAILABLE', context) }
    if (!response.ok || value.error && !(stage === 'call' && ['queued', 'dispatched', 'completed', 'unknown', 'not_started'].includes(value.requestState))) {
      const code = /^[A-Z][A-Z0-9_]{1,79}$/.test(value.error?.code || '') ? value.error.code : 'PC_RESPONSE_INVALID'
      fail(code, { ...context, status: response.status, effectOutcome: value.effectOutcome === 'not_started' || ENROLLMENT_REFUSALS.has(code) || PC_REFUSAL_CODES.has(code) ? 'not_started' : context.effectOutcome })
    }
    return value
  }
  const scope = value => { identity(value); return { organizationId: value.organizationId, enrollmentId: value.enrollmentId } }
  const expected = value => ({ ...value, integrationId })
  return Object.freeze({
    origin: base, integrationId,
    async issue(input) {
      const bound = scope(input)
      if (!UUID.test(input.requestId || '') || !HASH.test(input.invitationHash || '') || !['win32', 'darwin'].includes(input.platform) ||
        typeof input.label !== 'string' || input.label.length < 1 || input.label.length > 80 || !timestamp(input.expiresAt)) fail('PC_ENROLLMENT_INPUT_INVALID')
      const payload = { ...bound, requestId: input.requestId, invitationHash: input.invitationHash, label: input.label, platform: input.platform, expiresAt: input.expiresAt }
      return validateEnrollmentStatus(await request('/integrations/enrollments/issue', payload, { stage: 'issue', requestId: input.requestId }), expected(payload))
    },
    async status(input) {
      const payload = scope(input)
      if (input.invitationHash !== undefined) { if (!HASH.test(input.invitationHash)) fail('PC_ENROLLMENT_INPUT_INVALID'); payload.invitationHash = input.invitationHash }
      return validateEnrollmentStatus(await request('/integrations/enrollments/status', payload, { stage: 'enrollment_status' }), expected(input))
    },
    async grant(input) {
      const bound = scope(input); deviceIdentity(input.deviceId)
      if (!UUID.test(input.requestId || '') || input.policyId !== DIAGNOSTIC_POLICY || !timestamp(input.expiresAt) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) fail('PC_ENROLLMENT_INPUT_INVALID')
      return validateEnrollmentStatus(await request('/integrations/enrollments/grant', { ...bound, requestId: input.requestId, deviceId: input.deviceId,
        policyId: input.policyId, expiresAt: input.expiresAt, expectedRevision: input.expectedRevision }, { stage: 'grant', requestId: input.requestId }), expected(bound))
    },
    async revoke(input) {
      const bound = scope(input)
      if (!UUID.test(input.requestId || '')) fail('PC_ENROLLMENT_INPUT_INVALID')
      const value = validateEnrollmentStatus(await request('/integrations/enrollments/revoke', { ...bound, requestId: input.requestId }, { stage: 'revoke', requestId: input.requestId }), expected(bound))
      if (value.phase !== 'revoked') fail('PC_ENROLLMENT_PROOF_INVALID')
      return value
    },
    forBinding(binding) {
      const bound = scope({ organizationId: binding.organization_id, enrollmentId: binding.provider_enrollment_id })
      const target = binding.pc_device_id
      deviceIdentity(target)
      if (binding.provider_kind !== 'integration' || binding.provider_integration_id !== integrationId ||
        !Number.isSafeInteger(binding.provider_grant_revision) || binding.provider_grant_revision < 1 ||
        JSON.stringify(binding.approved_runbooks) !== JSON.stringify(['health_diagnostics'])) fail('PC_ENROLLMENT_SCOPE_INVALID')
      const checkTarget = id => { if (id !== target) fail('PC_IDENTITY_INVALID') }
      const checkGrant = value => {
        if (value.device?.id !== target || value.phase !== 'consumed' || !value.grant.active || value.grant.policyId !== DIAGNOSTIC_POLICY ||
          value.grant.revision !== binding.provider_grant_revision || value.grant.expiresAt !== Date.parse(binding.expires_at)) fail('INTEGRATION_GRANT_REQUIRED', { effectOutcome: 'not_started' })
      }
      return Object.freeze({
        async listDevices() {
          const value = validateEnrollmentStatus(await request('/integrations/enrollments/status', bound, { stage: 'discovery' }), expected(bound))
          checkGrant(value)
          return [{ ...value.device, lastSeen: value.device.lastSeen ? new Date(value.device.lastSeen).toISOString() : null }]
        },
        async capabilities(deviceId) {
          checkTarget(deviceId)
          const value = await request('/integrations/capabilities', { ...bound, deviceId }, { stage: 'capabilities', deviceId })
          const service = value.serviceScope
          if (!object(value.device) || value.device.id !== target || value.catalogSource !== 'DEVICE_ANNOUNCEMENT' || !Array.isArray(value.tools) ||
            !value.tools.length || value.tools.length > 200 || new Set(value.tools.map(tool => tool?.name)).size !== value.tools.length ||
            value.tools.some(tool => !object(tool) || !['system.health', 'system.info'].includes(tool.name) || !object(tool.inputSchema) || tool.inputSchema.type !== 'object') ||
            !object(service) || service.organizationId !== bound.organizationId || service.enrollmentId !== bound.enrollmentId || service.deviceId !== target ||
            service.policyId !== DIAGNOSTIC_POLICY || service.revision !== binding.provider_grant_revision || Date.parse(service.expiresAt) !== Date.parse(binding.expires_at)) fail('PC_CATALOG_UNVERIFIED', { stage: 'capabilities', deviceId })
          return value
        },
        async call({ deviceId, requestId, tool, args = {} }) {
          checkTarget(deviceId)
          if (!UUID.test(requestId || '') || !['system.health', 'system.info'].includes(tool) || !object(args) || Object.keys(args).length) fail('PC_ENROLLMENT_SCOPE_INVALID', { effectOutcome: 'not_started' })
          return receipt(await request('/integrations/call', { ...bound, deviceId, requestId, tool, args }, { stage: 'call', deviceId, requestId }), deviceId, requestId, true)
        },
        async receipt({ deviceId, requestId }) {
          checkTarget(deviceId)
          if (!UUID.test(requestId || '')) fail('PC_IDENTITY_INVALID')
          return receipt(await request('/integrations/receipt', { ...bound, deviceId, requestId }, { stage: 'receipt', deviceId, requestId }), deviceId, requestId, false)
        },
      })
    },
  })
}
