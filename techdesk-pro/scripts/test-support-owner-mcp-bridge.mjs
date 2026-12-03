// Test-only file mailbox for an explicitly supervised owner MCP connection.
// This has no network transport, credentials, application fallback, or generic
// command proxy. The production HTTP adapter is NOT qualified by this mode.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, lstat, link, unlink, readdir, appendFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PersonalCommandsError } from '../lib/technician/personal-commands.js'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const STATES = new Set(['queued', 'dispatched', 'completed', 'unknown', 'not_started'])
const ACTIONS = new Set(['devices.list', 'devices.capabilities', 'devices.call', 'devices.receipt'])
const MAX_MAILBOX_BYTES = 4 * 1024 * 1024
const DEADLINE_MS = 120000
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const sleep = milliseconds => new Promise(done => setTimeout(done, milliseconds))
const expectedTarget = Object.freeze({
  deviceId: '944ba56a-aa36-4e55-90d5-e3c143c5f5d5',
  path: '/Users/komlankouhikocrecyolympe/kocre-qa/managed-config.json',
  bytes: 50, sha256: 'e8c517ba8a01d21f7fbb07ed820a600efca2403231b59f5b52df239be9768f18',
})

async function readJson(path) {
  const info = await lstat(path)
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= MAX_MAILBOX_BYTES, 'Invalid mailbox file')
  return JSON.parse(await readFile(path, 'utf8'))
}

async function atomicNewJson(path, value) {
  const text = JSON.stringify(value) + '\n'
  assert.ok(Buffer.byteLength(text) <= MAX_MAILBOX_BYTES, 'Mailbox payload exceeds its bound')
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { flag: 'wx', mode: 0o600 })
  try { await link(temporary, path) } finally { await unlink(temporary) }
}

function exactKeys(value, keys) {
  assert.ok(object(value), 'Arguments must be an object')
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), 'Unexpected native argument')
}

function validateNativeCall(request, control) {
  assert.ok(UUID.test(request.requestId || ''), 'A stable request UUID is required')
  assert.equal(request.deviceId, expectedTarget.deviceId, 'Wrong bridge device')
  assert.ok(['system.health', 'system.info', 'filesystem.info', 'filesystem.read', 'filesystem.write'].includes(request.tool), 'Native tool is outside this canary')
  if (request.tool.startsWith('system.')) exactKeys(request.args, [])
  else {
    assert.equal(request.args?.path, expectedTarget.path, 'Wrong fixture path')
    if (request.tool === 'filesystem.info') exactKeys(request.args, ['path'])
    if (request.tool === 'filesystem.read') {
      exactKeys(request.args, ['path', 'encoding'])
      assert.equal(request.args.encoding, 'base64')
    }
    if (request.tool === 'filesystem.write') {
      assert.equal(control.allowWrites, true, 'Preflight cannot publish a write')
      assert.notEqual(request.scenario, 'preflight', 'Preflight cannot publish a write under any run mode')
      exactKeys(request.args, ['path', 'content', 'overwrite', 'operationId'])
      assert.equal(typeof request.args.content, 'string')
      assert.equal(Buffer.byteLength(request.args.content), expectedTarget.bytes, 'Wrong fixture size')
      assert.equal(hash(request.args.content), expectedTarget.sha256, 'Wrong fixture contents')
      assert.equal(request.args.overwrite, true)
      assert.match(request.args.operationId, /^kocre-[a-f0-9-]{36}-managed-file-restore-v1$/)
    }
  }
}

export function validateOwnerBridgeRequest(request, control, issued = []) {
  assert.equal(control.kind, 'kocre-owner-mcp-bridge-v1')
  assert.ok(UUID.test(control.runId || ''))
  for (const [key, value] of Object.entries(expectedTarget)) assert.equal(control.target?.[key], value, 'Bridge target is not the pinned QA fixture')
  assert.equal(request.kind, 'kocre-owner-mcp-request-v1')
  assert.equal(request.runId, control.runId)
  assert.ok(UUID.test(request.exchangeId || ''))
  assert.ok(Number.isSafeInteger(request.sequence) && request.sequence >= 1)
  assert.ok(['preflight', 'lost_response', 'child_crash', 'verification_unavailable', 'human_takeover'].includes(request.scenario))
  assert.ok(ACTIONS.has(request.action), 'Unsupported bridge action')
  assert.equal(request.deviceId, expectedTarget.deviceId)
  assert.ok(Number.isFinite(Date.parse(request.createdAt)) && Date.parse(request.expiresAt) - Date.parse(request.createdAt) === DEADLINE_MS)
  if (request.action === 'devices.call') validateNativeCall(request, control)
  else assert.ok(request.tool === undefined && request.args === undefined, 'Only call requests can contain native arguments')
  if (request.action === 'devices.receipt') {
    assert.ok(UUID.test(request.requestId || ''))
    assert.ok(issued.some(item => item.deviceId === request.deviceId && item.requestId === request.requestId), 'Receipt UUID was never issued by this run')
  } else if (request.action !== 'devices.call') assert.equal(request.requestId, undefined)
  return request
}

async function readControl(directory) {
  const info = await lstat(directory)
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Bridge directory must be a real private directory')
  return readJson(join(directory, 'control.json'))
}

async function readIssued(directory) {
  const text = await readFile(join(directory, 'issued.jsonl'), 'utf8')
  assert.ok(Buffer.byteLength(text) < MAX_MAILBOX_BYTES)
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

export async function initializeOwnerMcpBridge({ directory, runId, target, allowWrites }) {
  directory = resolve(directory)
  assert.ok(UUID.test(runId || ''))
  for (const [key, value] of Object.entries(expectedTarget)) assert.equal(target[key], value)
  await mkdir(directory, { mode: 0o700 }) // A run never reuses another run's mailbox.
  for (const name of ['requests', 'responses', 'reserved', 'incoming']) await mkdir(join(directory, name), { mode: 0o700 })
  await writeFile(join(directory, 'issued.jsonl'), '', { flag: 'wx', mode: 0o600 })
  const control = { kind: 'kocre-owner-mcp-bridge-v1', schemaVersion: 1, runId, target: expectedTarget, allowWrites: allowWrites === true, requestDeadlineMs: DEADLINE_MS, qualification: 'Owner MCP only; production scoped HTTP adapter and service admission are outside this mode.' }
  await atomicNewJson(join(directory, 'control.json'), control)
  return { directory, runId }
}

// Root pump: inspect -> reserve once -> invoke exactly the requested MCP tool ->
// publish its original CallToolResult. A reserved request must never be sent again.
export async function inspectOwnerBridgePending(directory) {
  directory = resolve(directory)
  const control = await readControl(directory)
  let request
  try { request = await readJson(join(directory, 'pending.json')) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  const issued = await readIssued(directory)
  validateOwnerBridgeRequest(request, control, issued)
  if (request.action === 'devices.call') {
    const original = issued.filter(item => item.requestId === request.requestId)
    assert.equal(original.length, 1, 'Native identity must have one durable issuance')
    assert.equal(original[0].exchangeId, request.exchangeId, 'Native identity cannot move to another exchange')
    assert.equal(original[0].tool, request.tool)
    assert.equal(original[0].argsSha256, hash(JSON.stringify(request.args)), 'Issued arguments cannot change')
    assert.equal(original[0].scenario, request.scenario)
    if (request.tool === 'filesystem.write') assert.equal(issued.filter(item => item.scenario === request.scenario && item.tool === 'filesystem.write').length, 1, 'Only one write may be issued per scenario')
  }
  const requestDigest = hash(JSON.stringify(request))
  let reserved = false
  try { await lstat(join(directory, 'reserved', `${request.exchangeId}.json`)); reserved = true }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  return { request, requestDigest, reserved, expired: Date.now() >= Date.parse(request.expiresAt) }
}

export async function reserveOwnerBridgeDispatch(directory, exchangeId) {
  const pending = await inspectOwnerBridgePending(directory)
  assert.ok(pending && pending.request.exchangeId === exchangeId, 'The requested exchange is not pending')
  assert.equal(pending.expired, false, 'An expired exchange must never be dispatched')
  assert.equal(pending.reserved, false, 'This exchange was already reserved; do not replay it')
  if (pending.request.action === 'devices.call') await atomicNewJson(join(resolve(directory), 'reserved', `native-${pending.request.requestId}.json`), { exchangeId, requestId: pending.request.requestId, reservedAt: new Date().toISOString() })
  await atomicNewJson(join(resolve(directory), 'reserved', `${exchangeId}.json`), {
    kind: 'kocre-owner-mcp-reservation-v1', runId: pending.request.runId, exchangeId,
    requestDigest: pending.requestDigest, action: pending.request.action,
    requestId: pending.request.requestId ?? null, reservedAt: new Date().toISOString(),
  })
  return pending
}

export async function publishOwnerBridgeResponse(directory, response) {
  directory = resolve(directory)
  const pending = await inspectOwnerBridgePending(directory)
  assert.ok(pending?.reserved, 'A response requires the exact reserved exchange')
  const reservation = await readJson(join(directory, 'reserved', `${pending.request.exchangeId}.json`))
  assert.equal(reservation.runId, pending.request.runId)
  assert.equal(reservation.exchangeId, pending.request.exchangeId)
  assert.equal(reservation.requestDigest, pending.requestDigest, 'Pending content changed after reservation')
  assert.equal(reservation.action, pending.request.action)
  assert.equal(reservation.requestId, pending.request.requestId ?? null)
  assert.equal(response.kind, 'kocre-owner-mcp-response-v1')
  assert.equal(response.runId, pending.request.runId)
  assert.equal(response.exchangeId, pending.request.exchangeId)
  assert.equal(response.requestDigest, pending.requestDigest)
  assert.equal(response.action, pending.request.action)
  assert.ok(Number.isFinite(Date.parse(response.receivedAt)))
  const raw = object(response.mcpResult) && Array.isArray(response.mcpResult.content)
  const transportFailure = response.transportError === 'OWNER_MCP_TRANSPORT_UNKNOWN'
  assert.notEqual(raw, transportFailure, 'Provide the genuine MCP result or an explicit transport failure, never both')
  await atomicNewJson(join(directory, 'responses', `${response.exchangeId}.json`), response)
  return { published: true, exchangeId: response.exchangeId, rawMcpPreserved: raw }
}

function payloads(result) {
  const values = []
  if (object(result?.structuredContent)) values.push(result.structuredContent)
  for (const item of result?.content || []) {
    if (item?.type !== 'text' || typeof item.text !== 'string') continue
    try { const value = JSON.parse(item.text); if (object(value)) values.push(value) } catch { /* prose is not provider evidence */ }
  }
  return values
}

function failure(result, context) {
  const code = payloads(result).map(value => value?.error?.code).find(value => /^[A-Z][A-Z0-9_]{1,79}$/.test(value || '')) || 'PC_RESPONSE_INVALID'
  // An MCP error code alone is not authoritative native no-effect evidence.
  // Only a coherent, identity-matched not_started receipt may establish that.
  throw new PersonalCommandsError(code, { ...context, effectOutcome: context.stage === 'call' ? 'unknown' : 'not_applicable' })
}

function uniquePayload(result, predicate, context) {
  const matches = payloads(result).filter(predicate)
  if (!matches.length) failure(result, context)
  assert.ok(matches.every(value => JSON.stringify(value) === JSON.stringify(matches[0])), 'Conflicting provider payloads')
  return matches[0]
}

export function normalizeOwnerMcpReceipt(mcpResult, { deviceId, requestId, call }) {
  const context = { stage: call ? 'call' : 'receipt', deviceId, requestId, effectOutcome: call ? 'unknown' : 'not_applicable' }
  if (mcpResult?.isError === true) failure(mcpResult, context)
  const value = uniquePayload(mcpResult, item => item.requestId === requestId && STATES.has(call ? item.requestState : item.state), context)
  if (value.deviceId !== undefined && value.deviceId !== deviceId) throw new PersonalCommandsError('PC_RESPONSE_IDENTITY_MISMATCH', context)
  const state = call ? value.requestState : value.state
  let result
  if (call) {
    const { requestId: _requestId, requestState: _requestState, deviceId: _deviceId, ...native } = value
    result = native
  } else result = value.result
  if (state === 'completed' && !object(result) || result !== null && result !== undefined && !object(result)) throw new PersonalCommandsError('PC_RESPONSE_INVALID', context)
  return { deviceId, requestId, state, pending: state === 'queued' || state === 'dispatched' || result?.pending === true, result: result ?? null, ...(Number.isFinite(value.deadline) ? { deadline: value.deadline } : {}) }
}

export function createOwnerMcpBridgeClient({ directory, runId, tracePath, scenario, dropWriteResponse = false, blockedRequestIds = new Set() }) {
  directory = resolve(directory)
  let dropped = false
  const event = value => appendFile(tracePath, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, scenario, transport: 'owner-mcp-bridge', ...value }) + '\n', { mode: 0o600 })
  async function exchange(action, fields = {}) {
    const context = { stage: action === 'devices.call' ? 'call' : action === 'devices.receipt' ? 'receipt' : 'discovery', deviceId: expectedTarget.deviceId, requestId: fields.requestId, effectOutcome: action === 'devices.call' ? 'unknown' : 'not_applicable' }
    if (blockedRequestIds.has(fields.requestId)) {
      await event({ kind: 'verification_transport_blocked', action, requestId: fields.requestId, deviceId: expectedTarget.deviceId, tool: fields.tool ?? null, forwarded: false })
      throw new PersonalCommandsError('PC_TRANSPORT_UNAVAILABLE', context)
    }
    const control = await readControl(directory)
    assert.equal(control.runId, runId)
    assert.equal(await inspectOwnerBridgePending(directory), null, 'Only one exchange may be in flight')
    const issued = await readIssued(directory)
    const created = Date.now()
    const request = { kind: 'kocre-owner-mcp-request-v1', schemaVersion: 1, runId, exchangeId: randomUUID(), sequence: (await readdir(join(directory, 'requests'))).length + 1, scenario, action, deviceId: expectedTarget.deviceId, ...fields, createdAt: new Date(created).toISOString(), expiresAt: new Date(created + DEADLINE_MS).toISOString() }
    validateOwnerBridgeRequest(request, control, issued)
    if (action === 'devices.call') {
      assert.ok(!issued.some(item => item.requestId === fields.requestId), 'An issued native command is never replayed by this bridge')
      if (fields.tool === 'filesystem.write') assert.ok(!issued.some(item => item.scenario === scenario && item.tool === 'filesystem.write'), 'Only one write may be issued per scenario')
      await appendFile(join(directory, 'issued.jsonl'), JSON.stringify({ deviceId: request.deviceId, requestId: request.requestId, exchangeId: request.exchangeId, scenario, tool: request.tool, argsSha256: hash(JSON.stringify(request.args)), issuedAt: request.createdAt }) + '\n', { mode: 0o600 })
    }
    await atomicNewJson(join(directory, 'requests', `${request.exchangeId}.json`), request)
    await atomicNewJson(join(directory, 'pending.json'), request)
    await event({ kind: 'bridge_request', action, requestId: fields.requestId ?? null, deviceId: expectedTarget.deviceId, tool: fields.tool ?? null, exchangeId: request.exchangeId })
    console.log(JSON.stringify({ ownerMcpBridge: 'waiting', directory, exchangeId: request.exchangeId, action, scenario, requestId: fields.requestId ?? null, tool: fields.tool ?? null }))
    for (;;) {
      let response
      try { response = await readJson(join(directory, 'responses', `${request.exchangeId}.json`)) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (response) {
        assert.equal(response.kind, 'kocre-owner-mcp-response-v1')
        assert.equal(response.runId, runId)
        assert.equal(response.exchangeId, request.exchangeId)
        assert.equal(response.requestDigest, hash(JSON.stringify(request)))
        assert.equal(response.action, action)
        await unlink(join(directory, 'pending.json'))
        if (response.transportError) {
          await event({ kind: 'bridge_transport_unknown', action, requestId: fields.requestId ?? null, exchangeId: request.exchangeId })
          throw new PersonalCommandsError('PC_TRANSPORT_UNAVAILABLE', context)
        }
        await event({ kind: 'mcp_response', action, requestId: fields.requestId ?? null, deviceId: expectedTarget.deviceId, tool: fields.tool ?? null, exchangeId: request.exchangeId })
        return response.mcpResult
      }
      if (Date.now() >= created + DEADLINE_MS) {
        await event({ kind: 'bridge_timeout', action, requestId: fields.requestId ?? null, exchangeId: request.exchangeId, pendingPreserved: true })
        throw new PersonalCommandsError('PC_TRANSPORT_UNAVAILABLE', context)
      }
      await sleep(200)
    }
  }
  return Object.freeze({
    async listDevices() {
      const raw = await exchange('devices.list')
      if (raw.isError) failure(raw, { stage: 'discovery' })
      const value = uniquePayload(raw, item => Array.isArray(item.devices), { stage: 'discovery' })
      const devices = value.devices.filter(item => item.id === expectedTarget.deviceId)
      assert.equal(devices.length, 1, 'The exact device must occur once in actual discovery')
      assert.ok(['online', 'offline', 'revoked'].includes(devices[0].status))
      return devices
    },
    async capabilities(deviceId) {
      assert.equal(deviceId, expectedTarget.deviceId)
      const raw = await exchange('devices.capabilities')
      if (raw.isError) failure(raw, { stage: 'capabilities', deviceId })
      const value = uniquePayload(raw, item => Array.isArray(item.tools), { stage: 'capabilities', deviceId })
      assert.equal(value.device?.id, deviceId)
      assert.equal(value.catalogSource, 'DEVICE_ANNOUNCEMENT')
      assert.ok(value.tools.length > 0 && value.tools.length <= 200)
      return value
    },
    async call({ deviceId, requestId, tool, args = {} }) {
      assert.equal(deviceId, expectedTarget.deviceId)
      const raw = await exchange('devices.call', { deviceId, requestId, tool, args })
      const receipt = normalizeOwnerMcpReceipt(raw, { deviceId, requestId, call: true })
      if (dropWriteResponse && !dropped && tool === 'filesystem.write') {
        assert.equal(receipt.state, 'completed')
        assert.equal(receipt.result?.atomic, true)
        assert.equal(receipt.result?.bytes, expectedTarget.bytes)
        dropped = true
        await event({ kind: 'write_response_discarded_after_native_completion', action: 'devices.call', requestId, deviceId, tool })
        throw new PersonalCommandsError('PC_TRANSPORT_UNAVAILABLE', { stage: 'call', deviceId, requestId, effectOutcome: 'unknown' })
      }
      return receipt
    },
    async receipt({ deviceId, requestId }) {
      assert.equal(deviceId, expectedTarget.deviceId)
      return normalizeOwnerMcpReceipt(await exchange('devices.receipt', { deviceId, requestId }), { deviceId, requestId, call: false })
    },
  })
}
