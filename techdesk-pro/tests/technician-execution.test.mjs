import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { executeRunbook } from '../lib/technician/execution.js'
import { PersonalCommandsError } from '../lib/technician/personal-commands.js'
import { RUNBOOKS, sha256, canonical, prepareRunbook, validateNativeArguments, assertNativeTool } from '../lib/technician/runbooks.js'
import nativeCatalog from './fixtures/personal-commands-native-readonly.json' with { type: 'json' }

const ids = {
  job: '11111111-1111-4111-8111-111111111111', org: '22222222-2222-4222-8222-222222222222',
  binding: '33333333-3333-4333-8333-333333333333', device: '44444444-4444-4444-8444-444444444444',
  pc: '55555555-5555-4555-8555-555555555555', approver: '66666666-6666-4666-8666-666666666666',
  other: '77777777-7777-4777-8777-777777777777',
}
const instant = Date.parse('2026-12-02T12:00:00Z')
const expected = 'managed_fixture=approved\n'
const opProperty = { type: 'string', minLength: 8, maxLength: 128 }
function descriptor(name, properties = {}, required = [], mutating = false) {
  return { name, annotations: { readOnlyHint: !mutating }, inputSchema: { type: 'object', properties, required, additionalProperties: false } }
}
const tools = [
  descriptor('system.health'), descriptor('system.info'),
  descriptor('filesystem.info', { path: { type: 'string' } }, ['path']),
  descriptor('filesystem.read', { path: { type: 'string' }, encoding: { type: 'string', enum: ['utf8', 'base64'] } }, ['path']),
  descriptor('filesystem.write', { path: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' }, operationId: opProperty }, ['path', 'content'], true),
]

test('the actually observed native Mac catalog accepts the bounded runbook requests', () => {
  assert.equal(nativeCatalog.catalogSource, 'DEVICE_ANNOUNCEMENT')
  assertNativeTool(nativeCatalog, 'system.health', {}, false)
  assertNativeTool(nativeCatalog, 'system.info', {}, false)
  assertNativeTool(nativeCatalog, 'filesystem.info', { path: '/synthetic/managed.conf' }, false)
  assertNativeTool(nativeCatalog, 'filesystem.read', { path: '/synthetic/managed.conf', encoding: 'base64' }, false)
  assertNativeTool(nativeCatalog, 'filesystem.write', { path: '/synthetic/managed.conf', content: expected, overwrite: true, operationId: `kocre-${ids.job}-managed-file-restore-v1` }, true)
})

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kocre-managed-fixture-'))
  const target = path.join(directory, 'managed.conf')
  await fs.writeFile(target, options.initial ?? 'managed_fixture=broken\n')
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const job = { id: ids.job, organizationId: ids.org, deviceId: ids.device, leaseOwner: 'qa-worker', leaseFence: 1 }
  const binding = {
    id: ids.binding, organization_id: ids.org, device_id: ids.device, pc_device_id: ids.pc,
    approved_runbooks: [RUNBOOKS.HEALTH, RUNBOOKS.RESTORE],
    runbook_config: { [RUNBOOKS.RESTORE]: { path: target, expectedContent: expected, expectedSha256: sha256(Buffer.from(expected)), expectedBytes: Buffer.byteLength(expected), maxBytes: 16384 } },
    scope_kind: 'operator', service_order_id: null, scope_evidence: 'Synthetic owner-approved managed configuration fixture only.',
    approved_by: ids.approver, expires_at: '2026-12-03T12:00:00Z', revoked_at: null,
  }
  const flags = { active: true, ...options }, rows = new Map(), requests = new Map(), calls = [], records = []
  let writes = 0, metadataCalls = 0
  const rawJob = () => ({ id: job.id, organization_id: job.organizationId, lease_owner: job.leaseOwner, lease_fence: job.leaseFence })
  const current = () => {
    if (!flags.active) throw Object.assign(Error('Not a current AI execution lease'), { code: 'SUPPORT_LEASE_INVALID' })
  }
  const operations = {
    async assertCurrent(args) {
      flags.onAssert?.({ args, calls, writes })
      current()
      assert.equal(args.jobId, job.id); assert.equal(args.workerId, job.leaseOwner); assert.equal(args.fence, job.leaseFence)
      return { job: rawJob(), binding: structuredClone(flags.freshBinding ?? binding) }
    },
    async begin(args) {
      current()
      if (flags.foreignLock && args.mutating) return { operation: null, created: false, blockedOperation: { id: ids.other, pc_request_id: ids.other } }
      const old = rows.get(args.stepKey)
      if (old) {
        assert.equal(canonical(old.args), canonical(args.args))
        return { operation: structuredClone(old), created: false, blockedOperation: null }
      }
      const row = {
        id: randomUUID(), job_id: job.id, step_key: args.stepKey, device_binding_id: binding.id,
        pc_device_id: binding.pc_device_id, pc_request_id: randomUUID(), runbook_id: args.runbookId,
        tool: args.tool, args: structuredClone(args.args), mutating: args.mutating, state: 'prepared', receipt: {}, evidence: {},
      }
      if (flags.wrongOperationTarget && args.mutating) row.pc_device_id = ids.other
      rows.set(args.stepKey, row)
      return { operation: structuredClone(row), created: true, blockedOperation: null }
    },
    async record(args) {
      current()
      const row = [...rows.values()].find(row => row.id === args.operationId)
      assert.ok(row)
      if (['completed', 'failed'].includes(row.state) && args.state !== row.state) throw Object.assign(Error('Terminal operation'), { code: 'SUPPORT_OPERATION_TERMINAL' })
      if (args.state === 'dispatched' && row.state !== 'prepared') throw Object.assign(Error('Already dispatched'), { code: 'SUPPORT_OPERATION_ALREADY_DISPATCHED' })
      if (row.mutating && args.state === 'failed' && row.state !== 'prepared' && args.evidence?.noEffect !== true) throw Object.assign(Error('No confirmed pre-effect refusal'), { code: 'SUPPORT_UNCERTAIN_EFFECT_REQUIRES_RECONCILIATION' })
      if (flags.failCompletionSave && row.mutating && args.state === 'completed') {
        flags.failCompletionSave = false
        throw Object.assign(Error('Synthetic DB unavailable'), { code: 'DATABASE_UNAVAILABLE' })
      }
      Object.assign(row, { state: args.state, receipt: structuredClone(args.receipt), evidence: structuredClone(args.evidence) })
      records.push(structuredClone(args))
      flags.onRecord?.(row, args)
      return structuredClone(row)
    },
  }
  const pcDevice = { id: ids.pc, platform: process.platform, status: 'online' }
  const pc = {
    async listDevices() { metadataCalls++; return [{ ...pcDevice, ...(flags.offline ? { status: 'offline' } : {}) }] },
    async capabilities(deviceId) {
      metadataCalls++; assert.equal(deviceId, ids.pc)
      return { device: { ...pcDevice, ...(flags.wrongCatalogTarget ? { id: ids.other } : {}) }, catalogSource: flags.fallbackCatalog ? 'CONNECTION_FALLBACK_NOT_DEVICE_VERIFIED' : 'DEVICE_ANNOUNCEMENT', tools: structuredClone(flags.tools ?? tools) }
    },
    async call(input) {
      calls.push(structuredClone(input)); assert.equal(input.deviceId, ids.pc)
      const persisted = [...rows.values()].find(row => row.pc_request_id === input.requestId)
      assert.ok(persisted, 'operation identity must be persisted before the call')
      assert.equal(persisted.state, 'dispatched', 'dispatch intent must be committed before the call')
      let result
      if (input.tool === 'system.health') result = flags.healthError ? { error: { code: flags.healthError } } : { ok: true, mode: 'full', killSwitchActive: !!flags.stop }
      else if (input.tool === 'system.info') result = { hostname: 'synthetic-fixture', platform: process.platform, uptimeSeconds: 100 }
      else if (input.tool === 'filesystem.info') result = { path: target, type: flags.symlink ? 'symlink' : 'file', size: (await fs.stat(target)).size }
      else if (input.tool === 'filesystem.read') {
        assert.equal(input.args.path, target)
        const bytes = await fs.readFile(target)
        result = { path: target, encoding: 'base64', size: bytes.length, sourceSha256: sha256(bytes), byteOffset: 0, bytesReturned: bytes.length, nextByteOffset: null, truncated: false, data: bytes.toString('base64') }
        if (flags.truncatedRead) result.truncated = true
        if (flags.forgedHash) result.sourceSha256 = 'a'.repeat(64)
      } else if (input.tool === 'filesystem.write') {
        assert.equal(input.args.path, target); assert.equal(input.args.content, expected)
        if (flags.writeRefusal) result = { error: { code: flags.writeRefusal } }
        else {
          writes++
          await fs.writeFile(target, flags.corruptAfterWrite ? 'still broken\n' : input.args.content)
          result = { path: target, bytes: Buffer.byteLength(expected), overwritten: true, atomic: true }
          if (flags.badWriteReceipt) result.path = '/unrelated-path'
        }
      } else throw Error('Unexpected unqualified tool')
      const receipt = { deviceId: input.deviceId, requestId: input.requestId, state: 'completed', pending: false, result }
      if (!flags.loseReceipt) requests.set(input.requestId, structuredClone(receipt))
      if (input.tool === 'filesystem.write' && flags.loseWriteResponse) {
        flags.loseWriteResponse = false
        throw new PersonalCommandsError('PC_TRANSPORT_UNAVAILABLE', { stage: 'call', effectOutcome: 'unknown', deviceId: input.deviceId, requestId: input.requestId })
      }
      return receipt
    },
    async receipt({ deviceId, requestId }) {
      assert.equal(deviceId, ids.pc)
      const value = requests.get(requestId)
      if (!value) throw new PersonalCommandsError('DEVICE_REQUEST_UNKNOWN', { stage: 'receipt' })
      return structuredClone(value)
    },
  }
  return {
    job, binding, pc, operations, flags, rows, calls, records, requests, target,
    get writes() { return writes }, get metadataCalls() { return metadataCalls },
    run(runbookId = RUNBOOKS.RESTORE) { return executeRunbook({ job, binding, pc, operations, runbookId, now: () => instant }) },
  }
}

test('managed configuration is restored once and a different fresh read verifies exact bytes', async t => {
  const f = await fixture(t)
  const result = await f.run()
  assert.equal(result.status, 'verified'); assert.equal(result.resolved, true)
  assert.equal(await fs.readFile(f.target, 'utf8'), expected)
  assert.equal(f.writes, 1)
  assert.deepEqual(f.calls.map(call => call.tool), ['system.health', 'filesystem.info', 'filesystem.read', 'filesystem.write', 'filesystem.read'])
  assert.notEqual(f.calls[2].requestId, f.calls[4].requestId)
  const verification = [...f.rows.values()].find(row => row.evidence.verified === true)
  assert.equal(verification.tool, 'filesystem.read'); assert.equal(verification.mutating, false)
  assert.equal(verification.evidence.sha256, sha256(Buffer.from(expected)))
  assert.equal([...f.rows.values()].find(row => row.mutating).evidence.verified, undefined)
  assert.ok(!JSON.stringify(result).includes(expected))
})

test('already-correct managed file gets independent readback without a write', async t => {
  const f = await fixture(t, { initial: expected })
  const result = await f.run()
  assert.equal(result.code, 'MANAGED_FILE_ALREADY_CORRECT'); assert.equal(result.resolved, true)
  assert.equal(f.writes, 0)
  assert.equal(f.calls.filter(call => call.tool === 'filesystem.read').length, 2)
})

test('health diagnostics observe the device and never resolve the customer issue', async t => {
  const f = await fixture(t)
  const result = await f.run(RUNBOOKS.HEALTH)
  assert.equal(result.status, 'observed'); assert.equal(result.resolved, false)
  assert.deepEqual(f.calls.map(call => call.tool), ['system.health', 'system.info'])
  assert.equal(f.writes, 0)
})

test('wrong organization, selected device, expired/revoked scope, and missing operator approval cause zero provider requests', async t => {
  const changes = [
    { organization_id: ids.other }, { device_id: ids.other }, { pc_device_id: 'a-hostname' },
    { expires_at: '2026-12-01T00:00:00Z' }, { expires_at: 'invalid-date' },
    { revoked_at: '2026-12-02T00:00:00Z' }, { approved_by: null }, { approved_runbooks: [] }, { scope_evidence: '' },
  ]
  for (const change of changes) await t.test(JSON.stringify(change), async t => {
    const f = await fixture(t); Object.assign(f.binding, change)
    const result = await f.run()
    assert.equal(result.resolved, false); assert.equal(result.status, 'blocked')
    assert.equal(f.calls.length, 0); assert.equal(f.metadataCalls, 0)
  })
})

test('fresh binding changes and takeover stop dispatch even after operation preparation', async t => {
  await t.test('scope changed', async t => {
    const f = await fixture(t)
    f.flags.freshBinding = structuredClone(f.binding); f.flags.freshBinding.runbook_config.managed_file_restore.path += '-other'
    const result = await f.run()
    assert.equal(result.code, 'EXECUTION_SCOPE_CHANGED'); assert.equal(f.metadataCalls, 0)
  })
  await t.test('takeover before write', async t => {
    const f = await fixture(t)
    f.flags.onRecord = row => { if (row.mutating && row.state === 'dispatched') f.flags.active = false }
    const result = await f.run()
    assert.equal(result.resolved, false); assert.equal(result.code, 'SUPPORT_LEASE_INVALID')
    assert.equal(f.writes, 0)
    assert.equal([...f.rows.values()].find(row => row.mutating).state, 'dispatched')
  })
  await t.test('takeover after write prevents false publication', async t => {
    const f = await fixture(t)
    f.flags.onAssert = ({ writes }) => { if (writes) f.flags.active = false }
    const result = await f.run()
    assert.equal(result.resolved, false); assert.equal(f.writes, 1)
    assert.equal([...f.rows.values()].filter(row => row.evidence.verified).length, 0)
  })
})

test('offline, native Stop/private, and native write refusal remain explicit and do not fall back', async t => {
  for (const [flags, code] of [[{ offline: true }, 'DEVICE_OFFLINE'], [{ stop: true }, 'KILL_SWITCH_ACTIVE'], [{ healthError: 'PRIVATE_HUMAN_ACTIVE' }, 'PRIVATE_HUMAN_ACTIVE'], [{ writeRefusal: 'MODE_READ_ONLY' }, 'MODE_READ_ONLY']]) await t.test(code, async t => {
    const f = await fixture(t, flags)
    const result = await f.run()
    assert.equal(result.code, code); assert.equal(result.resolved, false); assert.equal(f.writes, 0)
    assert.ok(f.calls.every(call => call.deviceId === ids.pc))
  })
})

test('foreign device lock and wrong persisted operation identity cannot dispatch a mutation', async t => {
  for (const [flags, code] of [[{ foreignLock: true }, 'DEVICE_RECONCILIATION_REQUIRED'], [{ wrongOperationTarget: true }, 'OPERATION_IDENTITY_MISMATCH']]) await t.test(code, async t => {
    const f = await fixture(t, flags)
    const result = await f.run()
    assert.equal(result.code, code); assert.equal(f.writes, 0); assert.equal(result.resolved, false)
  })
})

test('lost write response reconciles the original receipt and never repeats the effect', async t => {
  const f = await fixture(t, { loseWriteResponse: true })
  const first = await f.run()
  assert.equal(first.status, 'pending'); assert.equal(first.resolved, false); assert.equal(f.writes, 1)
  const operation = [...f.rows.values()].find(row => row.mutating), requestId = operation.pc_request_id
  assert.equal(operation.state, 'unknown')
  const second = await f.run()
  assert.equal(second.status, 'verified'); assert.equal(second.resolved, true)
  assert.equal(f.writes, 1); assert.equal(second.evidence.operation.requestId, requestId)
  assert.equal(second.evidence.operation.reconciled, true)
  assert.equal(f.calls.filter(call => call.tool === 'filesystem.write').length, 1)
})

test('missing uncertain receipt preserves the mutation fence and never creates a new write UUID', async t => {
  const f = await fixture(t, { loseWriteResponse: true, loseReceipt: true })
  await f.run()
  const operation = [...f.rows.values()].find(row => row.mutating), originalId = operation.pc_request_id
  const second = await f.run()
  assert.equal(second.status, 'pending'); assert.equal(second.resolved, false)
  assert.equal(f.writes, 1); assert.equal(operation.pc_request_id, originalId); assert.equal(operation.state, 'unknown')
})

test('result persistence failure remains unresolved, then recovers from the same receipt without another effect', async t => {
  const f = await fixture(t, { failCompletionSave: true })
  const first = await f.run()
  assert.equal(first.resolved, false); assert.equal(first.code, 'DATABASE_UNAVAILABLE')
  assert.equal([...f.rows.values()].find(row => row.mutating).state, 'dispatched')
  const second = await f.run()
  assert.equal(second.status, 'verified'); assert.equal(f.writes, 1)
})

test('competing invocations cannot dispatch the stable mutation twice', async t => {
  const f = await fixture(t)
  const results = await Promise.all([f.run(), f.run()])
  assert.equal(f.writes, 1)
  assert.ok(results.some(result => result.status === 'verified'))
  assert.equal(f.calls.filter(call => call.tool === 'filesystem.write').length, 1)
})

test('successful write receipt with failed independent postcondition never resolves', async t => {
  const f = await fixture(t, { corruptAfterWrite: true })
  const result = await f.run()
  assert.equal(result.code, 'FILE_POSTCONDITION_FAILED'); assert.equal(result.status, 'failed'); assert.equal(result.resolved, false)
  assert.equal(f.writes, 1); assert.equal([...f.rows.values()].filter(row => row.evidence.verified).length, 0)
})

test('unverified file output, oversized file, symlink, mismatched catalog, and failed write shape do not claim repair', async t => {
  for (const [flags, code, writes] of [
    [{ truncatedRead: true }, 'FILE_OBSERVATION_UNVERIFIED', 0],
    [{ forgedHash: true }, 'FILE_OBSERVATION_UNVERIFIED', 0],
    [{ initial: 'x'.repeat(16385) }, 'MANAGED_FILE_TARGET_UNVERIFIED', 0],
    [{ symlink: true }, 'MANAGED_FILE_TARGET_UNVERIFIED', 0],
    [{ wrongCatalogTarget: true }, 'PC_CATALOG_UNVERIFIED', 0],
    [{ fallbackCatalog: true }, 'PC_CATALOG_UNVERIFIED', 0],
    [{ badWriteReceipt: true }, 'PC_NATIVE_RESULT_UNVERIFIED', 1],
  ]) await t.test(code + ':' + Object.keys(flags).join(','), async t => {
    const f = await fixture(t, flags), result = await f.run()
    assert.equal(result.code, code); assert.equal(result.resolved, false); assert.equal(f.writes, writes)
  })
})

test('restoration rejects arbitrary model-shaped fields, path escapes, inconsistent content hash, and unsupported native schema', async t => {
  const f = await fixture(t)
  const config = structuredClone(f.binding.runbook_config.managed_file_restore)
  for (const altered of [
    { ...config, command: 'rm -rf /' }, { ...config, path: '../customer-secret' },
    { ...config, expectedSha256: 'a'.repeat(64) }, { ...config, expectedBytes: config.expectedBytes + 1 },
    { ...config, maxBytes: 1000000 },
  ]) assert.throws(() => prepareRunbook(RUNBOOKS.RESTORE, { runbookConfig: { [RUNBOOKS.RESTORE]: altered } }, process.platform))
  assert.equal(validateNativeArguments({ type: 'object', properties: {}, additionalProperties: false }, { command: 'unexpected' }), false)
  assert.equal(validateNativeArguments({ type: 'object', properties: {}, dependentRequired: { a: ['b'] } }, {}), false)
  f.flags.tools = tools.map(tool => tool.name === 'filesystem.write' ? { ...tool, annotations: { readOnlyHint: true } } : tool)
  const result = await f.run()
  assert.equal(result.code, 'RUNBOOK_CAPABILITY_UNVERIFIED'); assert.equal(f.writes, 0)
})
