import { createHash, randomUUID } from 'node:crypto'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const CODE = /^[A-Z][A-Z0-9_]{1,79}$/
const STATES = new Set(['queued', 'dispatched', 'completed', 'unknown', 'not_started'])
const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_ARGUMENT_BYTES = 65536

// These are known pre-dispatch/native authority refusals, not generic failures.
// An unfamiliar error after a mutation remains uncertain until reconciled.
export const PC_REFUSAL_CODES = new Set([
  'CONNECTION_OWNER_REQUIRED', 'DEVICE_UNKNOWN', 'DEVICE_UNKNOWN_OR_REVOKED',
  'DEVICE_OFFLINE', 'DEVICE_BUSY', 'DEVICE_CAPABILITY_UNAVAILABLE',
  'DEVICE_INPUT_INVALID', 'DEVICE_INPUT_TOO_LARGE', 'DEVICE_REQUEST_ID_INVALID',
  'DEVICE_REQUEST_ID_CONFLICT', 'DEVICE_COMMAND_EXPIRED',
  'CLIENT_REVOKED', 'CLIENT_AUTHENTICATION_REQUIRED', 'MODE_READ_ONLY',
  'KILL_SWITCH_ACTIVE', 'PRIVATE_HUMAN_ACTIVE', 'PRIVACY_ACTIVE',
  'POLICY_BLOCKED', 'AUTHORIZATION_REQUIRED', 'HUMAN_HANDOFF_REQUIRED',
  'PATH_NOT_ALLOWED', 'PATH_PROTECTED', 'PROTECTED_PATH',
])

export class PersonalCommandsError extends Error {
  constructor(code, { stage = 'configuration', effectOutcome = 'not_started', status, deviceId, requestId } = {}) {
    super('The endpoint connection could not complete this request.')
    this.name = 'PersonalCommandsError'
    this.code = CODE.test(code || '') ? code : 'PC_REQUEST_FAILED'
    this.stage = stage
    this.effectOutcome = effectOutcome
    if (Number.isInteger(status)) this.status = status
    if (UUID.test(deviceId || '')) this.deviceId = deviceId
    if (UUID.test(requestId || '')) this.requestId = requestId
  }
}

const fail = (code, context) => { throw new PersonalCommandsError(code, context) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const safeCode = value => CODE.test(value?.error?.code || '') ? value.error.code : 'PC_RESPONSE_INVALID'

function identity(deviceId, requestId) {
  if (!UUID.test(deviceId || '') || requestId !== undefined && !UUID.test(requestId || '')) fail('PC_IDENTITY_INVALID')
}

function configuredOrigin(value) {
  let parsed
  try { parsed = new URL(value) } catch { fail('PC_NOT_CONFIGURED') }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/' ||
      parsed.hostname === 'localhost' || /^(?:127\.|0\.|\[?::1\]?$)/.test(parsed.hostname)) fail('PC_ORIGIN_INVALID')
  return parsed.origin
}

async function readBounded(response, context) {
  const declared = response.headers?.get?.('content-length')
  if (declared !== null && declared !== undefined && Number(declared) > MAX_RESPONSE_BYTES) fail('PC_RESPONSE_TOO_LARGE', context)
  if (!response.body?.getReader) {
    const text = await response.text()
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) fail('PC_RESPONSE_TOO_LARGE', context)
    return text
  }
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        fail('PC_RESPONSE_TOO_LARGE', context)
      }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks).toString('utf8')
}

function parseWire(text, rpcId, context) {
  let value
  try {
    if (text.trimStart().startsWith('{')) value = JSON.parse(text)
    else {
      const events = text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean)
      const matches = events.filter(data => data !== '[DONE]').map(data => JSON.parse(data)).filter(item => rpcId === undefined || item.id === rpcId)
      if (matches.length !== 1) fail('PC_RESPONSE_INVALID', context)
      value = matches[0]
    }
  } catch (error) {
    if (error instanceof PersonalCommandsError) throw error
    fail('PC_RESPONSE_INVALID', context)
  }
  if (!object(value) || rpcId !== undefined && (value.jsonrpc !== '2.0' || value.id !== rpcId)) fail('PC_RESPONSE_INVALID', context)
  return value
}

function normalizeReceipt(value, { deviceId, requestId, call = false }) {
  const context = { stage: call ? 'call' : 'receipt', deviceId, requestId, effectOutcome: call ? 'unknown' : 'not_applicable' }
  const state = call ? value.requestState : value.state
  if (!object(value) || value.requestId !== requestId || !STATES.has(state) ||
      value.deviceId !== undefined && value.deviceId !== deviceId) fail('PC_RESPONSE_IDENTITY_MISMATCH', context)
  let result
  if (call) {
    const { requestId: _request, requestState: _state, deviceId: _device, ...native } = value
    result = native
  } else result = value.result
  if (state === 'completed' && !object(result)) fail('PC_RESPONSE_INVALID', context)
  if (result !== null && result !== undefined && !object(result)) fail('PC_RESPONSE_INVALID', context)
  return {
    deviceId, requestId, state,
    pending: state === 'queued' || state === 'dispatched' || result?.pending === true,
    result: result ?? null,
    ...(Number.isFinite(value.deadline) ? { deadline: value.deadline } : {}),
  }
}

/** App-owned bridge. The caller intentionally provisions these server secrets;
 * a connected ChatGPT tool never supplies credentials to this module.
 */
export function createPersonalCommandsClient({
  origin = process.env.KOCRE_PC_ORIGIN,
  serviceToken = process.env.KOCRE_PC_SERVICE_TOKEN,
  fetchImpl = fetch,
  callTimeoutMs = 65000,
} = {}) {
  const base = configuredOrigin(origin)
  if (typeof serviceToken !== 'string' || !/^pcs_v1_[A-Za-z0-9_-]{43}$/.test(serviceToken)) fail('PC_NOT_CONFIGURED')
  if (!Number.isInteger(callTimeoutMs) || callTimeoutMs < 1000 || callTimeoutMs > 65000) fail('PC_CONFIGURATION_INVALID')
  const principal = createHash('sha256').update(serviceToken).digest('hex')

  async function request(route, body, { stage, deviceId, requestId, rpcId } = {}) {
    const context = { stage, deviceId, requestId, effectOutcome: stage === 'call' ? 'unknown' : 'not_applicable' }
    let response, raw
    try {
      response = await fetchImpl(base + route, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store',
        headers: { authorization: `Bearer ${serviceToken}`, accept: 'application/json, text/event-stream', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(stage === 'call' ? callTimeoutMs : 12000),
      })
      raw = await readBounded(response, context)
    } catch (error) {
      if (error instanceof PersonalCommandsError) throw error
      fail('PC_TRANSPORT_UNAVAILABLE', context)
    }
    const value = parseWire(raw, rpcId, context)
    if (!response.ok || value.error && !(stage === 'call' && STATES.has(value.requestState))) {
      const code = safeCode(value)
      const notStarted = PC_REFUSAL_CODES.has(code) || value.effectOutcome === 'not_started'
      fail(code, { ...context, status: response.status, effectOutcome: stage === 'call' ? notStarted ? 'not_started' : 'unknown' : 'not_applicable' })
    }
    return value
  }

  return Object.freeze({
    async listDevices() {
      const value = await request('/admin/devices', undefined, { stage: 'discovery' })
      if (!Array.isArray(value.devices) || value.devices.length > 1000 || new Set(value.devices.map(row => row?.id)).size !== value.devices.length ||
          value.devices.some(row => !object(row) || !UUID.test(row.id || '') || !['online', 'offline', 'revoked'].includes(row.status) || !['win32', 'darwin', 'linux'].includes(row.platform))) fail('PC_DEVICE_LIST_INVALID', { stage: 'discovery' })
      return value.devices
    },
    async capabilities(deviceId) {
      identity(deviceId)
      const rpcId = randomUUID()
      const value = await request('/mcp/hub', { jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name: 'devices.capabilities', arguments: { deviceId } } }, { stage: 'capabilities', deviceId, rpcId })
      const payloads = []
      if (object(value.result?.structuredContent)) payloads.push(value.result.structuredContent)
      for (const block of value.result?.content || []) {
        if (block?.type !== 'text' || typeof block.text !== 'string') continue
        try { const parsed = JSON.parse(block.text); if (object(parsed)) payloads.push(parsed) } catch { /* non-JSON prose is not a catalog */ }
      }
      if (value.result?.isError) {
        const failure = payloads.find(payload => payload.error)
        fail(safeCode(failure), { stage: 'capabilities', deviceId })
      }
      const candidates = payloads.filter(payload => Array.isArray(payload.tools))
      const catalog = candidates[0]
      if (!catalog || candidates.some(candidate => JSON.stringify(candidate) !== JSON.stringify(catalog)) ||
          !object(catalog.device) || catalog.device.id !== deviceId || catalog.catalogSource !== 'DEVICE_ANNOUNCEMENT' ||
          catalog.tools.length < 1 || catalog.tools.length > 200 || new Set(catalog.tools.map(tool => tool?.name)).size !== catalog.tools.length ||
          catalog.tools.some(tool => !object(tool) || typeof tool.name !== 'string' || !/^[a-z][a-z0-9_.]{1,99}$/.test(tool.name) || !object(tool.inputSchema) || tool.inputSchema.type !== 'object')) fail('PC_CATALOG_UNVERIFIED', { stage: 'capabilities', deviceId })
      return catalog
    },
    async call({ deviceId, requestId, tool, args = {} }) {
      identity(deviceId, requestId)
      if (!UUID.test(requestId || '') || typeof tool !== 'string' || !/^[a-z][a-z0-9_.]{1,99}$/.test(tool) || !object(args)) fail('PC_INPUT_INVALID')
      if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGUMENT_BYTES) fail('PC_ARGUMENTS_TOO_LARGE')
      const value = await request('/admin/call', { deviceId, requestId, tool, args, principal }, { stage: 'call', deviceId, requestId })
      return normalizeReceipt(value, { deviceId, requestId, call: true })
    },
    async receipt({ deviceId, requestId }) {
      identity(deviceId, requestId)
      if (!UUID.test(requestId || '')) fail('PC_IDENTITY_INVALID')
      return normalizeReceipt(await request('/admin/receipt', { deviceId, requestId }, { stage: 'receipt', deviceId, requestId }), { deviceId, requestId })
    },
  })
}

export const PERSONAL_COMMANDS_LIMITS = Object.freeze({ maximumArgumentsBytes: MAX_ARGUMENT_BYTES, maximumResponseBytes: MAX_RESPONSE_BYTES })
