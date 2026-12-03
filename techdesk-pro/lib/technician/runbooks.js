import { createHash } from 'node:crypto'
import path from 'node:path'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const HASH = /^[a-f0-9]{64}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const RUNBOOKS = Object.freeze({ HEALTH: 'health_diagnostics', RESTORE: 'managed_file_restore' })
export const RUNBOOK_LIMITS = Object.freeze({ desiredBytes: 8192, existingBytes: 16384, observationAgeMs: 30000 })

export class TechnicianExecutionError extends Error {
  constructor(code, { status = 'blocked', evidence } = {}) {
    super('The technician could not verify the required execution conditions.')
    this.name = 'TechnicianExecutionError'
    this.code = code
    this.status = status
    if (evidence !== undefined) this.evidence = evidence
  }
}
export const rejectExecution = (code, options) => { throw new TechnicianExecutionError(code, options) }
export function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  rejectExecution('EXECUTION_DATA_INVALID')
}
export const sha256 = value => createHash('sha256').update(value).digest('hex')

function field(value, camel, snake = camel) {
  if (camel !== snake && value?.[camel] !== undefined && value?.[snake] !== undefined && canonical(value[camel]) !== canonical(value[snake])) rejectExecution('EXECUTION_IDENTITY_CONFLICT')
  return value?.[camel] ?? value?.[snake]
}

export function normalizeJob(job) {
  const normalized = {
    id: job?.id,
    organizationId: field(job, 'organizationId', 'organization_id'),
    deviceId: field(job, 'deviceId', 'device_id'),
    workerId: field(job, 'leaseOwner', 'lease_owner') ?? job?.workerId,
    fence: field(job, 'leaseFence', 'lease_fence') ?? job?.fence,
  }
  if (!UUID.test(normalized.id || '') || !UUID.test(normalized.organizationId || '') || !UUID.test(normalized.deviceId || '') ||
      typeof normalized.workerId !== 'string' || !normalized.workerId || normalized.workerId.length > 200 ||
      !Number.isSafeInteger(normalized.fence) || normalized.fence < 1) rejectExecution('EXECUTION_JOB_INVALID')
  return normalized
}

export function normalizeBinding(binding, job, runbookId, now) {
  const normalized = {
    id: binding?.id,
    organizationId: field(binding, 'organizationId', 'organization_id'),
    deviceId: field(binding, 'deviceId', 'device_id'),
    pcDeviceId: field(binding, 'pcDeviceId', 'pc_device_id'),
    approvedRunbooks: field(binding, 'approvedRunbooks', 'approved_runbooks'),
    runbookConfig: field(binding, 'runbookConfig', 'runbook_config'),
    scopeKind: field(binding, 'scopeKind', 'scope_kind'),
    serviceOrderId: field(binding, 'serviceOrderId', 'service_order_id') ?? null,
    scopeEvidence: field(binding, 'scopeEvidence', 'scope_evidence'),
    approvedBy: field(binding, 'approvedBy', 'approved_by'),
    expiresAt: field(binding, 'expiresAt', 'expires_at'),
    revokedAt: field(binding, 'revokedAt', 'revoked_at') ?? null,
  }
  if (!UUID.test(normalized.id || '') || !UUID.test(normalized.pcDeviceId || '') || normalized.organizationId !== job.organizationId || normalized.deviceId !== job.deviceId) rejectExecution('EXECUTION_TARGET_MISMATCH')
  if (!Array.isArray(normalized.approvedRunbooks) || !normalized.approvedRunbooks.includes(runbookId) || !object(normalized.runbookConfig) ||
      !UUID.test(normalized.approvedBy || '') || !['operator', 'service_order'].includes(normalized.scopeKind) ||
      typeof normalized.scopeEvidence !== 'string' || !normalized.scopeEvidence.trim() ||
      normalized.scopeKind === 'service_order' && !UUID.test(normalized.serviceOrderId || '')) rejectExecution('EXECUTION_SCOPE_UNVERIFIED')
  const expiry = Date.parse(normalized.expiresAt)
  if (normalized.revokedAt !== null || !Number.isFinite(expiry) || expiry <= now) rejectExecution('EXECUTION_SCOPE_EXPIRED')
  // Include integration routing in the immutable execution fingerprint. A
  // renewed or replaced grant must be selected through a fresh binding/job.
  if (binding.provider_kind === 'integration') {
    if (!UUID.test(binding.provider_enrollment_id || '') || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(binding.provider_integration_id || '') ||
      !Number.isSafeInteger(binding.provider_grant_revision) || binding.provider_grant_revision < 1 ||
      normalized.approvedRunbooks.length !== 1 || normalized.approvedRunbooks[0] !== RUNBOOKS.HEALTH) rejectExecution('EXECUTION_SCOPE_UNVERIFIED')
    normalized.provider = { kind: 'integration', enrollmentId: binding.provider_enrollment_id,
      integrationId: binding.provider_integration_id, grantRevision: binding.provider_grant_revision }
  } else if (binding.provider_kind !== undefined && binding.provider_kind !== 'legacy') rejectExecution('EXECUTION_SCOPE_UNVERIFIED')
  return normalized
}

export function prepareRunbook(runbookId, binding, platform) {
  if (runbookId === RUNBOOKS.HEALTH) return Object.freeze({ id: runbookId, version: 1, requiredTools: ['system.health', 'system.info'] })
  if (runbookId !== RUNBOOKS.RESTORE) rejectExecution('RUNBOOK_NOT_SUPPORTED')
  const config = binding.runbookConfig[runbookId]
  if (!object(config) || Object.keys(config).some(key => !['path', 'expectedContent', 'expectedSha256', 'expectedBytes', 'maxBytes'].includes(key))) rejectExecution('RUNBOOK_CONFIG_INVALID')
  const target = config.path, content = config.expectedContent, maximum = config.maxBytes ?? RUNBOOK_LIMITS.existingBytes
  if (typeof target !== 'string' || !target || target.length > 1024 || /[\x00-\x1f\x7f]/.test(target) || target !== target.trim() ||
      typeof content !== 'string' || /\0/.test(content) || Buffer.from(content, 'utf8').toString('utf8') !== content ||
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > RUNBOOK_LIMITS.existingBytes ||
      !Number.isSafeInteger(config.expectedBytes) || config.expectedBytes < 1 || config.expectedBytes > RUNBOOK_LIMITS.desiredBytes || config.expectedBytes > maximum ||
      Buffer.byteLength(content, 'utf8') !== config.expectedBytes || !HASH.test(config.expectedSha256 || '') || sha256(Buffer.from(content, 'utf8')) !== config.expectedSha256) rejectExecution('RUNBOOK_CONFIG_INVALID')
  const api = platform === 'win32' ? path.win32 : path.posix
  if (!['win32', 'darwin', 'linux'].includes(platform) || !api.isAbsolute(target) || api.normalize(target) !== target ||
      platform === 'win32' && !/^[A-Za-z]:\\/.test(target) || platform !== 'win32' && target.startsWith('//') || api.basename(target) === '') rejectExecution('RUNBOOK_PATH_INVALID')
  return Object.freeze({
    id: runbookId, version: 1, path: target, expectedContent: content,
    expectedSha256: config.expectedSha256, expectedBytes: config.expectedBytes, maxBytes: maximum,
    requiredTools: ['system.health', 'filesystem.info', 'filesystem.read', 'filesystem.write'],
  })
}

// This deliberately supports the simple native schemas used by the two
// qualified runbooks. A changed/unsupported schema withholds execution.
export function validateNativeArguments(schema, value, depth = 0) {
  const supported = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'const', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'description', 'title', 'default', 'examples', '$schema', '$id', '$comment', 'deprecated'])
  if (!object(schema) || depth > 12 || Object.keys(schema).some(key => !supported.has(key))) return false
  if (schema.const !== undefined && canonical(value) !== canonical(schema.const)) return false
  if (schema.enum && (!Array.isArray(schema.enum) || !schema.enum.some(item => canonical(item) === canonical(value)))) return false
  switch (schema.type) {
    case 'object': {
      if (!object(value) || schema.required && (!Array.isArray(schema.required) || schema.required.some(key => !Object.hasOwn(value, key)))) return false
      const properties = schema.properties ?? {}
      if (!object(properties)) return false
      return Object.entries(value).every(([key, item]) => Object.hasOwn(properties, key)
        ? validateNativeArguments(properties[key], item, depth + 1)
        : schema.additionalProperties === true || object(schema.additionalProperties) && validateNativeArguments(schema.additionalProperties, item, depth + 1))
    }
    case 'string':
      if (typeof value !== 'string' || schema.minLength !== undefined && value.length < schema.minLength || schema.maxLength !== undefined && value.length > schema.maxLength) return false
      if (schema.pattern !== undefined) { try { if (!new RegExp(schema.pattern).test(value)) return false } catch { return false } }
      return true
    case 'integer': return Number.isSafeInteger(value) && (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum)
    case 'number': return typeof value === 'number' && Number.isFinite(value) && (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    case 'array': return Array.isArray(value) && (schema.minItems === undefined || value.length >= schema.minItems) && (schema.maxItems === undefined || value.length <= schema.maxItems) && value.every(item => validateNativeArguments(schema.items, item, depth + 1))
    default: return false
  }
}

export function assertNativeTool(catalog, tool, args, mutating) {
  const descriptor = catalog.tools.find(item => item.name === tool)
  if (!descriptor || descriptor.availability?.supported === false || descriptor.annotations?.readOnlyHint !== !mutating || !validateNativeArguments(descriptor.inputSchema, args)) rejectExecution('RUNBOOK_CAPABILITY_UNVERIFIED')
}

export function readManagedFile(result, runbook) {
  if (!object(result) || result.path !== runbook.path || result.encoding !== 'base64' || result.truncated !== false || result.byteOffset !== 0 || result.nextByteOffset !== null ||
      !Number.isSafeInteger(result.size) || result.size < 0 || result.size > runbook.maxBytes || result.bytesReturned !== result.size ||
      typeof result.data !== 'string' || result.data.length > Math.ceil(runbook.maxBytes / 3) * 4 || !HASH.test(result.sourceSha256 || '')) rejectExecution('FILE_OBSERVATION_UNVERIFIED')
  const bytes = Buffer.from(result.data, 'base64')
  if (bytes.toString('base64') !== result.data || bytes.length !== result.size || sha256(bytes) !== result.sourceSha256) rejectExecution('FILE_OBSERVATION_UNVERIFIED')
  return { sha256: result.sourceSha256, bytes: result.size, matches: result.sourceSha256 === runbook.expectedSha256 && result.size === runbook.expectedBytes && bytes.equals(Buffer.from(runbook.expectedContent, 'utf8')) }
}
