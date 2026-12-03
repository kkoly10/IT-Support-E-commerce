// Focused synthetic checks for the test-only mailbox. No MCP/native tool is
// called. The approved fixture is read locally only to test its exact hash guard.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeOwnerMcpBridge, createOwnerMcpBridgeClient, inspectOwnerBridgePending, reserveOwnerBridgeDispatch, publishOwnerBridgeResponse, validateOwnerBridgeRequest, normalizeOwnerMcpReceipt } from './test-support-owner-mcp-bridge.mjs'

const target = { deviceId: '944ba56a-aa36-4e55-90d5-e3c143c5f5d5', path: '/Users/komlankouhikocrecyolympe/kocre-qa/managed-config.json', bytes: 50, sha256: 'e8c517ba8a01d21f7fbb07ed820a600efca2403231b59f5b52df239be9768f18' }
const runId = randomUUID(), requestId = randomUUID(), now = Date.now()
const control = { kind: 'kocre-owner-mcp-bridge-v1', runId, target, allowWrites: true }
const content = await readFile(target.path, 'utf8')
const request = { kind: 'kocre-owner-mcp-request-v1', runId, exchangeId: randomUUID(), sequence: 1, scenario: 'lost_response', action: 'devices.call', deviceId: target.deviceId, requestId, tool: 'filesystem.write', args: { path: target.path, content, overwrite: true, operationId: `kocre-${randomUUID()}-managed-file-restore-v1` }, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 120000).toISOString() }
let checks = 0
const check = async action => { await action(); checks++ }
await check(() => assert.equal(validateOwnerBridgeRequest(request, control), request))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, deviceId: randomUUID() }, control)))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, args: { ...request.args, path: target.path + '.other' } }, control)))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, args: { ...request.args, content: 'x'.repeat(50) } }, control)))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, args: { ...request.args, overwrite: false } }, control)))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, tool: 'process.exec' }, control)))
await check(() => assert.throws(() => validateOwnerBridgeRequest(request, { ...control, allowWrites: false })))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, scenario: 'preflight' }, control)))
await check(() => assert.throws(() => validateOwnerBridgeRequest({ ...request, action: 'devices.receipt', tool: undefined, args: undefined }, control, [])))
const raw = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
for (const state of ['queued', 'dispatched', 'unknown', 'not_started']) await check(() => {
  const receipt = normalizeOwnerMcpReceipt(raw({ requestId, state, result: null }), { deviceId: target.deviceId, requestId, call: false })
  assert.equal(receipt.state, state)
  assert.equal(receipt.pending, ['queued', 'dispatched'].includes(state))
  assert.equal(receipt.result, null)
})
await check(() => assert.throws(() => normalizeOwnerMcpReceipt(raw({ deviceId: randomUUID(), requestId, state: 'completed', result: {} }), { deviceId: target.deviceId, requestId, call: false })))
await check(() => assert.throws(() => normalizeOwnerMcpReceipt(raw({ requestId: randomUUID(), state: 'completed', result: {} }), { deviceId: target.deviceId, requestId, call: false })))
await check(() => assert.throws(() => normalizeOwnerMcpReceipt({ ...raw({ requestId, requestState: 'completed', atomic: true, bytes: 50 }), isError: true }, { deviceId: target.deviceId, requestId, call: true }), error => error.effectOutcome === 'unknown'))
await check(() => assert.throws(() => normalizeOwnerMcpReceipt(raw({ requestId: randomUUID(), requestState: 'completed', atomic: true, error: { code: 'DEVICE_OFFLINE' } }), { deviceId: target.deviceId, requestId, call: true }), error => error.effectOutcome === 'unknown'))
await check(() => {
  const native = { requestId, requestState: 'completed', path: target.path, bytes: 50, atomic: true, overwritten: true, syntheticGuardTest: true }
  const receipt = normalizeOwnerMcpReceipt(raw(native), { deviceId: target.deviceId, requestId, call: true })
  assert.equal(receipt.state, 'completed'); assert.equal(receipt.pending, false)
  assert.equal(receipt.result.syntheticGuardTest, true); assert.equal(receipt.result.requestState, undefined)
})
const base = await mkdtemp(join(tmpdir(), 'kocre-owner-bridge-guards-'))
const directory = join(base, 'mailbox'), tracePath = join(base, 'trace.jsonl')
const originalLog = console.log
console.log = () => {} // Synthetic exchanges must not look like live pump work.
try {
  await initializeOwnerMcpBridge({ directory, runId, target, allowWrites: true })
  await writeFile(tracePath, '', { flag: 'wx', mode: 0o600 })
  await check(async () => assert.equal((await lstat(directory)).mode & 0o777, 0o700))
  const client = createOwnerMcpBridgeClient({ directory, runId, tracePath, scenario: 'lost_response' })
  const syntheticCall = client.call({ deviceId: target.deviceId, requestId, tool: request.tool, args: request.args })
  const rejectedCall = assert.rejects(syntheticCall, error => error.code === 'PC_TRANSPORT_UNAVAILABLE' && error.effectOutcome === 'unknown')
  let pending
  for (let i = 0; i < 100; i++) { pending = await inspectOwnerBridgePending(directory); if (pending) break; await new Promise(done => setTimeout(done, 10)) }
  assert.ok(pending)
  await check(async () => assert.ok(await reserveOwnerBridgeDispatch(directory, pending.request.exchangeId)))
  await check(() => assert.rejects(reserveOwnerBridgeDispatch(directory, pending.request.exchangeId)))
  await check(() => assert.rejects(client.call({ deviceId: target.deviceId, requestId: randomUUID(), tool: 'system.health', args: {} })))
  const response = { kind: 'kocre-owner-mcp-response-v1', runId, exchangeId: pending.request.exchangeId, requestDigest: pending.requestDigest, action: pending.request.action, receivedAt: new Date().toISOString(), transportError: 'OWNER_MCP_TRANSPORT_UNKNOWN' }
  await check(() => assert.rejects(publishOwnerBridgeResponse(directory, { ...response, requestDigest: 'wrong' })))
  const reservedPath = join(directory, 'reserved', `${pending.request.exchangeId}.json`)
  const reservation = JSON.parse(await readFile(reservedPath, 'utf8'))
  await writeFile(reservedPath, JSON.stringify({ ...reservation, requestDigest: 'tampered' }))
  await check(() => assert.rejects(publishOwnerBridgeResponse(directory, response)))
  await writeFile(reservedPath, JSON.stringify(reservation))
  await publishOwnerBridgeResponse(directory, response)
  await check(async () => rejectedCall)
  await check(() => assert.rejects(client.call({ deviceId: target.deviceId, requestId, tool: request.tool, args: request.args })))
  await check(() => assert.rejects(client.call({ deviceId: target.deviceId, requestId: randomUUID(), tool: request.tool, args: request.args })))
  await check(() => assert.rejects(client.receipt({ deviceId: target.deviceId, requestId: randomUUID() })))
  await check(async () => assert.equal((await lstat(join(directory, 'responses', `${pending.request.exchangeId}.json`))).mode & 0o777, 0o600))
} finally { console.log = originalLog; await rm(base, { recursive: true, force: true }) }
console.log(`PASS ${checks} synthetic owner MCP bridge guard checks; no MCP/native command was dispatched`)
