import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createPersonalCommandsClient, PersonalCommandsError } from '../lib/technician/personal-commands.js'

const deviceId = '11111111-1111-4111-8111-111111111111'
const otherDeviceId = '22222222-2222-4222-8222-222222222222'
const requestId = '33333333-3333-4333-8333-333333333333'
const serviceToken = 'pcs_v1_' + 's'.repeat(43)
const origin = 'https://pc-fixture.example'
const device = { id: deviceId, platform: 'darwin', status: 'online', capabilities: ['system.health'] }
const tool = { name: 'system.health', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } }
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
function client(handler) {
  const calls = []
  return {
    calls,
    pc: createPersonalCommandsClient({ origin, serviceToken, fetchImpl: async (url, options) => {
      const body = options.body === undefined ? undefined : JSON.parse(options.body)
      calls.push({ url, options, body })
      return handler(url, body, options)
    } }),
  }
}

test('PC adapter pins a clean HTTPS origin and never accepts incomplete credentials', () => {
  for (const bad of ['http://pc-fixture.example', 'https://user:secret@pc-fixture.example', origin + '/path', origin + '?device=x', origin + '#secret', 'https://localhost', 'https://127.0.0.1']) {
    assert.throws(() => createPersonalCommandsClient({ origin: bad, serviceToken }), PersonalCommandsError)
  }
  for (const bad of ['', 'short', serviceToken + '\n']) assert.throws(() => createPersonalCommandsClient({ origin, serviceToken: bad }), PersonalCommandsError)
  assert.throws(() => createPersonalCommandsClient({ origin, serviceToken: '', ownerToken: 'synthetic-owner-cannot-be-a-fallback' }), { code: 'PC_NOT_CONFIGURED' })
  assert.throws(() => createPersonalCommandsClient({ origin, serviceToken: 'synthetic-owner-cannot-be-a-service-token' }), { code: 'PC_NOT_CONFIGURED' })
})

test('discovery and execution use the app credential only in headers and derive the scoped service principal', async () => {
  const { pc, calls } = client((url, body) => url.endsWith('/admin/devices') ? json({ devices: [device] }) : json({ requestId: body.requestId, requestState: 'completed', ok: true }))
  assert.deepEqual(await pc.listDevices(), [device])
  const result = await pc.call({ deviceId, requestId, tool: 'system.health', args: {} })
  assert.equal(result.state, 'completed')
  assert.equal(result.result.ok, true)
  assert.equal(calls[1].body.principal, createHash('sha256').update(serviceToken).digest('hex'))
  for (const call of calls) {
    assert.equal(call.options.headers.authorization, `Bearer ${serviceToken}`)
    assert.equal(call.options.redirect, 'error')
    assert.equal(call.options.cache, 'no-store')
    assert.ok(!call.url.includes(serviceToken))
    assert.ok(!String(call.options.body).includes(serviceToken))
  }
})

test('capability lookup reads exact native MCP schemas from JSON and SSE', async t => {
  for (const sse of [false, true]) await t.test(sse ? 'SSE' : 'JSON', async () => {
    const catalog = { device, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: [tool] }
    const { pc, calls } = client((_url, body) => {
      const value = { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(catalog) }] } }
      return sse ? new Response(`event: message\ndata: ${JSON.stringify(value)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : json(value)
    })
    assert.deepEqual(await pc.capabilities(deviceId), catalog)
    assert.equal(calls[0].url, origin + '/mcp/hub')
    assert.equal(calls[0].body.params.name, 'devices.capabilities')
    assert.deepEqual(calls[0].body.params.arguments, { deviceId })
  })
})

test('wrong-target, fallback, duplicate, and failed catalogs never become executable schemas', async t => {
  const cases = [
    { device: { ...device, id: otherDeviceId }, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: [tool] },
    { device, catalogSource: 'CONNECTION_FALLBACK_NOT_DEVICE_VERIFIED', tools: [tool] },
    { device, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: [tool, tool] },
    { device, catalogSource: 'DEVICE_ANNOUNCEMENT', tools: [{ ...tool, inputSchema: {} }] },
  ]
  for (const [index, catalog] of cases.entries()) await t.test(String(index), async () => {
    const { pc } = client((_url, body) => json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(catalog) }] } }))
    await assert.rejects(pc.capabilities(deviceId), { code: 'PC_CATALOG_UNVERIFIED' })
  })
  const { pc } = client((_url, body) => json({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'PRIVATE_HUMAN_ACTIVE', message: serviceToken } }) }] } }))
  await assert.rejects(pc.capabilities(deviceId), error => error.code === 'PRIVATE_HUMAN_ACTIVE' && !error.message.includes(serviceToken))
})

test('pending and durable receipt results preserve original identity and do not resubmit', async () => {
  const { pc, calls } = client(url => url.endsWith('/admin/call')
    ? json({ requestId, requestState: 'dispatched', pending: true })
    : json({ requestId, state: 'completed', result: { ok: true }, deadline: 12345 }))
  const pending = await pc.call({ deviceId, requestId, tool: 'system.health', args: {} })
  assert.equal(pending.pending, true)
  const receipt = await pc.receipt({ deviceId, requestId })
  assert.equal(receipt.state, 'completed')
  assert.equal(receipt.result.ok, true)
  assert.deepEqual(calls[1].body, { deviceId, requestId })
  assert.equal(calls.filter(call => call.url.endsWith('/admin/call')).length, 1)
})

test('HTTP success containing a refusal is a refusal; completed native errors remain receipt evidence', async () => {
  const refusal = client(() => json({ error: { code: 'DEVICE_OFFLINE', message: 'PRIVATE_DIAGNOSTIC' } }))
  await assert.rejects(refusal.pc.call({ deviceId, requestId, tool: 'system.health', args: {} }), error => error.code === 'DEVICE_OFFLINE' && error.effectOutcome === 'not_started' && !error.message.includes('PRIVATE_DIAGNOSTIC'))
  const native = client(() => json({ requestId, requestState: 'completed', error: { code: 'KILL_SWITCH_ACTIVE' } }))
  const result = await native.pc.call({ deviceId, requestId, tool: 'system.health', args: {} })
  assert.equal(result.result.error.code, 'KILL_SWITCH_ACTIVE')
})

test('lost, malformed, oversized, and mismatched mutation responses retain uncertainty without retry', async t => {
  for (const [name, handler, code] of [
    ['lost', () => { throw new Error(serviceToken) }, 'PC_TRANSPORT_UNAVAILABLE'],
    ['malformed', () => new Response('<html>private outage</html>'), 'PC_RESPONSE_INVALID'],
    ['oversized', () => new Response('x'.repeat(1024 * 1024 + 1)), 'PC_RESPONSE_TOO_LARGE'],
    ['wrong-request', () => json({ requestId: otherDeviceId, requestState: 'completed', ok: true }), 'PC_RESPONSE_IDENTITY_MISMATCH'],
    ['wrong-device', () => json({ requestId, deviceId: otherDeviceId, requestState: 'completed', ok: true }), 'PC_RESPONSE_IDENTITY_MISMATCH'],
  ]) await t.test(name, async () => {
    const { pc, calls } = client(handler)
    await assert.rejects(pc.call({ deviceId, requestId, tool: 'filesystem.write', args: { path: '/owned-fixture', content: 'fixture' } }), error => error.code === code && error.effectOutcome === 'unknown' && error.requestId === requestId && !error.message.includes(serviceToken))
    assert.equal(calls.length, 1)
  })
})

test('bad IDs and oversized arguments cause zero network requests', async () => {
  const { pc, calls } = client(() => { throw Error('Must not contact hub') })
  await assert.rejects(pc.call({ deviceId: 'host-name', requestId, tool: 'system.health' }), { code: 'PC_IDENTITY_INVALID' })
  await assert.rejects(pc.call({ deviceId, requestId, tool: 'filesystem.write', args: { content: 'x'.repeat(65537) } }), { code: 'PC_ARGUMENTS_TOO_LARGE' })
  assert.equal(calls.length, 0)
})
