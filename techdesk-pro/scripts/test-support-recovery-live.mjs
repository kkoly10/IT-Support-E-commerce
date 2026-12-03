// Explicit live boundary canaries: disposable PostgreSQL plus either the existing
// scoped PC service grant or an explicitly selected owner MCP test-only bridge.
// This never connects to a hosted application DB or falls back between transports.
// The native fixture stays healthy: every staged write uses its already-approved
// exact contents. These exercise interruption boundaries, not natural diagnosis.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, mkdtemp, rm, chmod } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { initializeOwnerMcpBridge, createOwnerMcpBridgeClient } from './test-support-owner-mcp-bridge.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const root = resolve(dirname(scriptPath), '..')
const HASH = 'e8c517ba8a01d21f7fbb07ed820a600efca2403231b59f5b52df239be9768f18'
const TARGET = Object.freeze({
  origin: 'https://personal-commands-connection.vercel.app',
  deviceId: '944ba56a-aa36-4e55-90d5-e3c143c5f5d5',
  path: '/Users/komlankouhikocrecyolympe/kocre-qa/managed-config.json',
  bytes: 50, sha256: HASH,
})
const RUNBOOK = 'managed_file_restore'
const LEASE_SECONDS = 15
const OWNER_BRIDGE_LEASE_SECONDS = 300
const MIGRATIONS = [
  'supabase/migrations/20261202230516_support_technician_loop.sql',
  'supabase/migrations/20261203003751_support_operation_reconciliation.sql',
]
const SCENARIOS = ['lost_response', 'child_crash', 'verification_unavailable', 'human_takeover']
const hash = value => createHash('sha256').update(value).digest('hex')
const wait = milliseconds => new Promise(done => setTimeout(done, milliseconds))
const flag = name => process.argv.includes(name)
const option = name => {
  const index = process.argv.indexOf(name)
  return index < 0 ? undefined : process.argv[index + 1]
}
const errorCode = error => /^[A-Z0-9_]{3,80}$/.test(error?.code || '') ? error.code : error?.name || 'Error'

function appendEvent(path, event) {
  appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event }) + '\n', { mode: 0o600 })
}

function loadScopedEnvironment(envFile) {
  assert.ok(envFile, '--env-file must identify the existing scoped QA environment file')
  process.loadEnvFile(resolve(envFile))
  // Never pass any loaded Supabase/database credential to a client. PostgreSQL
  // clients below receive only a new explicit loopback connection configuration.
  const scope = { origin: process.env.KOCRE_PC_ORIGIN, serviceToken: process.env.KOCRE_PC_SERVICE_TOKEN }
  let origin
  try { origin = new URL(scope.origin) } catch { /* Report a boolean refusal, never a credential-bearing URL. */ }
  assert.ok(origin && origin.protocol === 'https:' && origin.origin === TARGET.origin && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash, 'The live canary is pinned to the already-qualified PC origin')
  assert.ok(/^pcs_v1_[A-Za-z0-9_-]{43}$/.test(scope.serviceToken || ''), 'An existing restricted service credential is required')
  return { ...scope, origin: origin.origin }
}

function trackedFetch({ tracePath, scenario, dropWriteResponse = false, blockedRequestIds = new Set() }) {
  let dropped = false
  return async (url, init) => {
    const route = new URL(url).pathname
    assert.equal(new URL(url).origin, TARGET.origin)
    assert.ok(['/admin/devices', '/mcp/hub', '/admin/call', '/admin/receipt'].includes(route))
    let body = {}
    if (typeof init?.body === 'string') body = JSON.parse(init.body)
    const event = { scenario, route, requestId: body.requestId || null, deviceId: body.deviceId || null, tool: body.tool || null }
    if (route === '/admin/call') {
      assert.equal(body.deviceId, TARGET.deviceId)
      assert.ok(['system.health', 'system.info', 'filesystem.info', 'filesystem.read', 'filesystem.write'].includes(body.tool))
      if (body.tool.startsWith('filesystem.')) assert.equal(body.args?.path, TARGET.path)
      if (body.tool === 'filesystem.write') {
        assert.equal(Buffer.byteLength(body.args.content), TARGET.bytes)
        assert.equal(hash(body.args.content), TARGET.sha256)
        assert.equal(body.args.overwrite, true)
        assert.match(body.args.operationId, /^kocre-[a-f0-9-]{36}-managed-file-restore-v1$/)
      }
    }
    if (blockedRequestIds.has(body.requestId)) {
      appendEvent(tracePath, { ...event, kind: 'verification_transport_blocked', forwarded: false })
      throw new Error('QA_VERIFICATION_TRANSPORT_UNAVAILABLE')
    }
    appendEvent(tracePath, { ...event, kind: 'http_send', forwarded: true })
    let response
    try { response = await fetch(url, init) }
    catch (error) { appendEvent(tracePath, { ...event, kind: 'http_transport_error', code: errorCode(error) }); throw error }
    let native = null
    if (route === '/admin/call' || route === '/admin/receipt') {
      const text = await response.clone().text()
      try { native = JSON.parse(text) } catch { /* Adapter validates the actual wire response. */ }
    }
    appendEvent(tracePath, {
      ...event, kind: 'http_response', status: response.status,
      state: native?.requestState || native?.state || null,
      returnedRequestId: native?.requestId || null,
      ...(body.tool === 'filesystem.write' ? { atomic: native?.atomic === true, bytes: native?.bytes ?? null } : {}),
    })
    if (dropWriteResponse && !dropped && route === '/admin/call' && body.tool === 'filesystem.write') {
      // Confirm that this injection truly occurred after the live write finished,
      // then discard the body before the production adapter can observe it.
      assert.equal(response.ok, true)
      assert.equal(native?.requestState, 'completed')
      assert.equal(native?.requestId, body.requestId)
      assert.equal(native?.atomic, true)
      assert.equal(native?.bytes, TARGET.bytes)
      await response.arrayBuffer()
      dropped = true
      appendEvent(tracePath, { ...event, kind: 'write_response_discarded_after_native_completion' })
      throw new Error('QA_WRITE_RESPONSE_LOST')
    }
    return response
  }
}

function localDatabaseClient(runtime, config) {
  assert.equal(config.host, '127.0.0.1')
  assert.ok(Number.isInteger(config.port) && config.port > 1024)
  assert.equal(config.database, 'postgres')
  const require = createRequire(join(runtime, 'package.json'))
  const { Client } = require('pg')
  return new Client({ ...config, connectionTimeoutMillis: 5000, application_name: 'kocre-disposable-recovery-canary' })
}

async function sqlRpc(runtime, config, name, args) {
  assert.match(name, /^support_[a-z_]+$/)
  for (const key of Object.keys(args)) assert.match(key, /^p_[a-z_]+$/)
  const client = localDatabaseClient(runtime, config)
  await client.connect()
  try {
    await client.query('begin')
    await client.query('set local role service_role')
    const entries = Object.entries(args)
    const result = await client.query(`select public.${name}(${entries.map(([key], i) => `${key} => $${i + 1}`).join(',')}) value`, entries.map(([, value]) => value))
    await client.query('commit')
    return result.rows[0].value
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally { await client.end() }
}

async function runCrashChild(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(manifest.kind, 'kocre-approved-same-content-boundary-canary-v1')
  assert.equal(manifest.scenario, 'child_crash')
  assert.equal(manifest.target.deviceId, TARGET.deviceId)
  assert.equal(manifest.target.sha256, TARGET.sha256)
  const ownerBridge = manifest.transportMode === 'owner-mcp-bridge'
  const { createPersonalCommandsClient } = await import('../lib/technician/personal-commands.js')
  const pc = ownerBridge
    ? createOwnerMcpBridgeClient({ directory: manifest.bridgeDirectory, runId: manifest.runId, tracePath: manifest.tracePath, scenario: manifest.scenario })
    : createPersonalCommandsClient({ ...loadScopedEnvironment(manifest.envFile), fetchImpl: trackedFetch({ tracePath: manifest.tracePath, scenario: manifest.scenario }) })
  const f = { p_job_id: manifest.job.id, p_worker_id: manifest.job.lease_owner, p_fence: manifest.job.lease_fence }
  const rpc = (name, args) => sqlRpc(manifest.runtime, manifest.db, name, args)
  await rpc('support_record_operation', { ...f, p_operation_id: manifest.operation.id, p_state: 'dispatched', p_receipt: {}, p_evidence: { boundaryCanary: manifest.scenario } })
  await rpc('support_assert_execution', { ...f, p_binding_id: manifest.binding.id, p_runbook_id: RUNBOOK })
  const receipt = await pc.call({ deviceId: TARGET.deviceId, requestId: manifest.operation.pc_request_id, tool: manifest.operation.tool, args: manifest.operation.args })
  assert.equal(receipt.state, 'completed')
  assert.equal(receipt.result?.atomic, true)
  assert.equal(receipt.result?.bytes, TARGET.bytes)
  if (ownerBridge) {
    // Tool-pumped delivery uses a normal 300s claim. After the genuine native
    // acknowledgement, the still-current child sets the actual crash lease to
    // 15s and dies without recording completion. No artificial expiry is used.
    await rpc('support_checkpoint_job', { ...f, p_phase: 'device_work', p_checkpoint: {}, p_lease_seconds: LEASE_SECONDS })
  }
  appendEvent(manifest.tracePath, { scenario: manifest.scenario, kind: 'child_native_write_acknowledged_before_sigkill', requestId: receipt.requestId, operationId: manifest.operation.id, crashLeaseSeconds: LEASE_SECONDS, leaseShortenedAfterNativeAck: ownerBridge })
  // The real write completed; the local DB still says dispatched. SIGKILL cannot
  // run JS catches/finally or convert this into a normal worker error path.
  process.kill(process.pid, 'SIGKILL')
  throw new Error('SIGKILL unexpectedly returned')
}

if (flag('--child')) {
  await runCrashChild(option('--child'))
} else if (!flag('--live') && !flag('--preflight')) {
  console.log(JSON.stringify({
    mode: 'plan-only', scenarios: SCENARIOS, target: TARGET,
    writes: 'Exactly one approved same-content boundary write per selected scenario; no writes in --preflight.',
    database: 'Fresh native PostgreSQL on random loopback port; no hosted DB credentials used.',
    usage: 'SUPPORT_PG_RUNTIME=/absolute/runtime node scripts/test-support-recovery-live.mjs --preflight|--live (--env-file /absolute/scoped-env OR --owner-mcp-bridge) --output /absolute/ignored-qa-directory [--scenario NAME]',
    ownerMcpBridge: 'Explicit test-only file mailbox; no env loading or scoped HTTP adapter/admission qualification. Root must pump actual MCP results.',
    limits: ['Boundary canaries, not natural-language diagnosis', 'No native reboot or Vercel process termination', 'HTTP submission count requires separate native audit corroboration'],
  }, null, 2))
} else {
  await main()
}

async function main() {
  const runtime = resolve(process.env.SUPPORT_PG_RUNTIME || '')
  assert.ok(process.env.SUPPORT_PG_RUNTIME, 'SUPPORT_PG_RUNTIME must identify the pinned native runtime')
  const ownerBridge = flag('--owner-mcp-bridge')
  assert.notEqual(flag('--live'), flag('--preflight'), 'Select exactly one run mode')
  assert.ok(!ownerBridge || !option('--env-file'), 'Owner bridge mode cannot load a scoped environment')
  const envFile = ownerBridge ? undefined : resolve(option('--env-file') || '')
  assert.ok(ownerBridge || option('--env-file'))
  const output = resolve(option('--output') || '')
  assert.ok(option('--output'), '--output is required so a canary never loses its operation manifest')
  assert.ok(!output.startsWith(root + '/'), 'Evidence output must be outside the source checkout')
  await mkdir(output, { recursive: true, mode: 0o700 })
  await chmod(output, 0o700)
  const scope = ownerBridge ? null : loadScopedEnvironment(envFile)
  const selected = option('--scenario') ? [option('--scenario')] : SCENARIOS
  assert.ok(selected.every(value => SCENARIOS.includes(value)))
  const runId = randomUUID()
  const tracePath = join(output, `${runId}-transport.jsonl`)
  const reportPath = join(output, `${runId}-report.json`)
  await writeFile(tracePath, '', { flag: 'wx', mode: 0o600 })
  const report = {
    schemaVersion: 1, runId, startedAt: new Date().toISOString(), outcome: 'running',
    mode: flag('--preflight') ? 'read-only-preflight' : 'live-boundary-canaries', target: TARGET,
    productionDatabaseAccess: false, nativeContentChanged: false,
    transportMode: ownerBridge ? 'owner-mcp-bridge' : 'scoped-service-http',
    scopedHttpAdmissionQualified: ownerBridge ? false : 'separate existing grant; these cases exercise recovery',
    localLeaseSeconds: ownerBridge ? OWNER_BRIDGE_LEASE_SECONDS : LEASE_SECONDS, crashLeaseSeconds: LEASE_SECONDS,
    sourceSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), sourceFiles: {},
    qualificationLimits: ['Disposable local PostgreSQL with actual project SQL', ownerBridge ? 'Real owner MCP connection and Mac endpoint; scoped service-token admission and production HTTP adapter are NOT qualified by this mode' : 'Real existing scoped PC hub and Mac endpoint', 'Explicit same-content operation-boundary canaries, not natural runbook diagnosis', 'Actual local child SIGKILL, not Vercel host termination', 'Native execution count requires separate endpoint audit'],
    scenarios: [],
  }
  for (const file of ['scripts/test-support-recovery-live.mjs', 'scripts/test-support-owner-mcp-bridge.mjs', 'scripts/test-support-owner-mcp-bridge-guards.mjs', 'lib/support/worker.js', 'lib/technician/execution.js', 'lib/technician/personal-commands.js', 'lib/support/job-store.js', 'tests/sql/support-baseline.sql', ...MIGRATIONS]) {
    report.sourceFiles[file] = hash(await readFile(join(root, file)))
  }
  const saveReport = async () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  await saveReport()
  const { createPersonalCommandsClient, PersonalCommandsError } = await import('../lib/technician/personal-commands.js')
  const { executeRunbook } = await import('../lib/technician/execution.js')
  const { createJobStore } = await import('../lib/support/job-store.js')
  const { default: EmbeddedPostgres } = await import(pathToFileURL(join(runtime, 'node_modules/embedded-postgres/dist/index.js')))
  const bridgeDirectory = ownerBridge ? join(output, `${runId}-owner-mcp-bridge`) : null
  if (ownerBridge) {
    await initializeOwnerMcpBridge({ directory: bridgeDirectory, runId, target: TARGET, allowWrites: flag('--live') })
    report.ownerMcpBridge = { directory: bridgeDirectory, requestDeadlineSeconds: 120, rawResponsesPreserved: true, scopedHttpAdmission: 'out of scope', productionHttpAdapter: 'out of scope' }
    await saveReport()
    console.log(JSON.stringify({ ownerMcpBridge: 'ready', directory: bridgeDirectory, runId, reportPath, scenario: selected }))
  }
  const newPc = (scenario, extras = {}) => ownerBridge
    ? createOwnerMcpBridgeClient({ directory: bridgeDirectory, runId, tracePath, scenario, ...extras })
    : createPersonalCommandsClient({ ...scope, fetchImpl: trackedFetch({ tracePath, scenario, ...extras }) })
  const preflightPc = newPc('preflight')
  const devices = await preflightPc.listDevices()
  assert.equal(devices.find(device => device.id === TARGET.deviceId)?.status, 'online')
  const catalog = await preflightPc.capabilities(TARGET.deviceId)
  assert.equal(catalog.device.id, TARGET.deviceId)
  assert.equal(catalog.device.platform, 'darwin')
  const initialReadId = randomUUID()
  const initial = await preflightPc.call({ deviceId: TARGET.deviceId, requestId: initialReadId, tool: 'filesystem.read', args: { path: TARGET.path, encoding: 'base64' } })
  assert.equal(initial.state, 'completed')
  assert.equal(initial.result.truncated, false)
  assert.equal(initial.result.sourceSha256, TARGET.sha256)
  const expectedBytes = Buffer.from(initial.result.data, 'base64')
  assert.equal(expectedBytes.length, TARGET.bytes)
  assert.equal(hash(expectedBytes), TARGET.sha256)
  const config = { path: TARGET.path, expectedContent: expectedBytes.toString('utf8'), expectedSha256: TARGET.sha256, expectedBytes: TARGET.bytes }
  report.preflight = { online: true, platform: 'darwin', requestId: initialReadId, bytes: expectedBytes.length, sha256: hash(expectedBytes) }
  await saveReport()
  const dataDir = await mkdtemp(join(tmpdir(), 'kocre-live-recovery-pg-'))
  const listener = createServer()
  await new Promise(done => listener.listen(0, '127.0.0.1', done))
  const port = listener.address().port
  await new Promise(done => listener.close(done))
  const db = { host: '127.0.0.1', port, database: 'postgres', user: 'postgres', password: randomUUID() }
  const cluster = new EmbeddedPostgres({ databaseDir: join(dataDir, 'data'), user: db.user, password: db.password, port, persistent: false,
    initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1', '-k', ''],
    onLog() {}, onError() {},
  })
  let owner
  const ids = Object.fromEntries(['organization', 'client', 'staff', 'device'].map(key => [key, randomUUID()]))
  const rpc = (name, args) => sqlRpc(runtime, db, name, args)
  // Production job-store and execution code are retained in both modes. Service
  // mode also retains the HTTP adapter. The owner bridge only substitutes the
  // explicit test transport, with a post-ack 15s lease in its crash child.
  const service = { async rpc(name, args) {
    try {
      const localArgs = ['support_claim_job', 'support_checkpoint_job'].includes(name) ? { ...args, p_lease_seconds: ownerBridge ? OWNER_BRIDGE_LEASE_SECONDS : LEASE_SECONDS } : args
      return { data: await rpc(name, localArgs), error: null }
    } catch (error) { return { data: null, error } }
  } }
  const store = createJobStore(service)
  let binding
  const f = job => ({ p_job_id: job.id, p_worker_id: job.lease_owner, p_fence: job.lease_fence })
  const opFields = (job, operation) => ({ jobId: job.id, workerId: job.lease_owner, fence: job.lease_fence, operationId: operation.id })
  const queryOne = async (sql, values) => (await owner.query(sql, values)).rows[0]
  const currentSnapshot = async conversationId => {
    const conversation = await queryOne('select * from support_conversations where id=$1', [conversationId])
    const ticket = await queryOne('select * from tickets where id=$1', [conversation.ticket_id])
    return { conversation, ticket }
  }
  const action = async (conversationId, name) => {
    const snapshot = await currentSnapshot(conversationId)
    return rpc('support_action', { p_actor_id: ids.staff, p_request_id: randomUUID(), p_payload: { conversationId, expectedRevision: snapshot.conversation.revision, action: name } })
  }
  const claimAndPin = async (conversationId, workerId) => {
    const job = await store.claim(workerId, conversationId)
    assert.ok(job, 'A canary worker must actually obtain the live SQL lease')
    return store.checkpoint(job, 'device_work', { selectedDeviceId: ids.device, bindingId: binding.id })
  }
  const freshCase = async scenario => {
    const requestId = randomUUID()
    const snapshot = await rpc('support_submit_message', { p_actor_id: ids.client, p_request_id: requestId, p_payload: {
      message: `[QA ${scenario}] Existing approved same-content managed-file recovery boundary canary.`, requestedAction: 'request_support', deviceId: ids.device,
    } })
    const job = await claimAndPin(snapshot.conversation.id, `canary-${scenario}-${runId}`)
    const args = { path: config.path, content: config.expectedContent, overwrite: true, operationId: `kocre-${job.id}-managed-file-restore-v1` }
    const begin = await store.operations.begin({ jobId: job.id, workerId: job.lease_owner, fence: job.lease_fence, stepKey: `${RUNBOOK}:restore:v1`, bindingId: binding.id, runbookId: RUNBOOK, tool: 'filesystem.write', args, mutating: true })
    assert.equal(begin.created, true)
    assert.ok(!begin.blockedOperation)
    const operation = begin.operation
    const entry = { scenario, state: 'prepared', conversationId: snapshot.conversation.id, ticketId: snapshot.ticket.id, originalJobId: job.id, originalOperationId: operation.id, nativeRequestId: operation.pc_request_id, nativeOperationId: args.operationId, originalFence: job.lease_fence }
    report.scenarios.push(entry)
    await saveReport() // Operation identity exists outside the child before any effect.
    return { scenario, snapshot, job, operation, entry }
  }
  const stageWrite = async (canary, { drop = false } = {}) => {
    const { job, operation, scenario } = canary
    await store.operations.record({ ...opFields(job, operation), state: 'dispatched', receipt: {}, evidence: { boundaryCanary: scenario } })
    await store.operations.assertCurrent({ jobId: job.id, workerId: job.lease_owner, fence: job.lease_fence, bindingId: binding.id, runbookId: RUNBOOK })
    const pc = newPc(scenario, { dropWriteResponse: drop })
    try {
      const receipt = await pc.call({ deviceId: TARGET.deviceId, requestId: operation.pc_request_id, tool: operation.tool, args: operation.args })
      assert.equal(drop, false, 'The loss injection must prevent the worker from receiving completion')
      assert.equal(receipt.state, 'completed')
      assert.equal(receipt.result?.atomic, true)
      assert.equal(receipt.result?.bytes, TARGET.bytes)
      await store.operations.record({ ...opFields(job, operation), state: 'completed', receipt, evidence: { boundaryCanary: scenario } })
      canary.entry.stateBeforeRecovery = 'completed'
    } catch (error) {
      if (!drop || !(error instanceof PersonalCommandsError) || error.code !== 'PC_TRANSPORT_UNAVAILABLE') throw error
      assert.equal(error.effectOutcome, 'unknown')
      await store.operations.record({ ...opFields(job, operation), state: 'unknown', receipt: {}, evidence: { code: error.code, effectOutcome: 'unknown', boundaryCanary: scenario } })
      canary.entry.stateBeforeRecovery = 'unknown'
    }
    if (drop) {
      const events = (await readFile(tracePath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      assert.equal(events.filter(event => event.scenario === scenario && event.kind === 'write_response_discarded_after_native_completion' && event.requestId === operation.pc_request_id).length, 1, 'The planned after-completion response loss must actually have occurred')
    }
    await saveReport()
  }
  const execute = (canary, job, { blockedRequestIds, onBegin } = {}) => {
    const operations = onBegin ? { ...store.operations, async begin(fields) { const value = await store.operations.begin(fields); await onBegin(fields, value); return value } } : store.operations
    return executeRunbook({ job, binding, runbookId: RUNBOOK, pc: newPc(canary.scenario, { blockedRequestIds }), operations })
  }
  const finishVerified = async (canary, job, result) => {
    assert.equal(result.resolved, true, `Recovery must independently verify: ${result.code}`)
    assert.equal(result.evidence.verification.matched, true)
    await store.finish(job, { state: 'succeeded', result: { ...result, verified: true, publicSender: 'system' }, publicMessage: result.customerSummary, ticketStatus: 'resolved' })
    const original = await queryOne('select * from technician_operations where id=$1', [canary.operation.id])
    assert.equal(original.state, 'completed')
    assert.equal(original.pc_request_id, canary.operation.pc_request_id)
    assert.equal(original.receipt?.requestId, canary.operation.pc_request_id)
    const verification = (await owner.query("select id,job_id,pc_request_id,created_at,evidence from technician_operations where job_id=$1 and tool='filesystem.read' and evidence->>'verified'='true' order by created_at", [job.id])).rows
    assert.equal(verification.length, 1)
    assert.notEqual(verification[0].pc_request_id, original.pc_request_id)
    assert.equal(verification[0].evidence.sha256, TARGET.sha256)
    assert.equal(verification[0].evidence.bytes, TARGET.bytes)
    const final = await currentSnapshot(canary.snapshot.conversation.id)
    assert.equal(final.ticket.status, 'resolved')
    const unresolved = await queryOne("select count(*)::int n from technician_operations where pc_device_id=$1 and mutating and state in ('prepared','dispatched','pending','unknown')", [TARGET.deviceId])
    assert.equal(unresolved.n, 0)
    const events = (await readFile(tracePath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.scenario === canary.scenario)
    const writes = events.filter(event => (ownerBridge ? event.kind === 'bridge_request' && event.action === 'devices.call' : event.kind === 'http_send' && event.route === '/admin/call') && event.tool === 'filesystem.write')
    assert.equal(writes.length, 1, 'Recovery must never submit a second write')
    assert.equal(writes[0].requestId, original.pc_request_id)
    const lastWriteResponse = events.find(event => event.kind === (ownerBridge ? 'mcp_response' : 'http_response') && event.tool === 'filesystem.write')
    const verifySend = events.find(event => event.kind === (ownerBridge ? 'bridge_request' : 'http_send') && event.requestId === verification[0].pc_request_id)
    assert.ok(lastWriteResponse && verifySend && verifySend.at >= lastWriteResponse.at)
    const receipts = events.filter(event => ownerBridge ? event.kind === 'bridge_request' && event.action === 'devices.receipt' : event.kind === 'http_send' && event.route === '/admin/receipt').map(event => event.requestId)
    const transportCounts = ownerBridge
      ? { writeBridgeRequests: writes.length, writeMcpResponses: events.filter(event => event.kind === 'mcp_response' && event.tool === 'filesystem.write').length, writeHttpSubmissions: null }
      : { writeHttpSubmissions: writes.length }
    if (ownerBridge) assert.equal(transportCounts.writeMcpResponses, 1)
    canary.entry.state = 'pass'
    Object.assign(canary.entry, { finalJobId: job.id, finalFence: job.lease_fence, resultCode: result.code, originalOperationState: original.state, transportMode: report.transportMode, ...transportCounts, receiptRequestIds: receipts, verification: verification[0], finalTicketStatus: final.ticket.status, finalControlMode: final.conversation.control_mode, nativeAuditCorroboration: 'required independently' })
    await saveReport()
    console.log(`PASS ${canary.scenario}: one ${ownerBridge ? 'owner MCP bridge write request' : 'HTTP write submission'}; original receipt identity; independent verification; resolved local QA ticket`)
  }

  try {
    await cluster.initialise()
    await cluster.start()
    owner = localDatabaseClient(runtime, db)
    await owner.connect()
    report.postgres = (await queryOne('select version() value')).value
    await owner.query(await readFile(join(root, 'tests/sql/support-baseline.sql'), 'utf8'))
    await owner.query('insert into auth.users(id,email) values($1,$2),($3,$4)', [ids.client, 'recovery-client@example.test', ids.staff, 'recovery-staff@example.test'])
    await owner.query("insert into organizations(id,name,slug) values($1,'Disposable recovery QA',$2)", [ids.organization, `recovery-${runId}`])
    await owner.query("insert into profiles(id,organization_id,email,full_name,role) values($1,$2,'recovery-client@example.test','Recovery client','client'),($3,$2,'recovery-staff@example.test','Recovery staff','admin')", [ids.client, ids.organization, ids.staff])
    await owner.query("insert into devices(id,organization_id,name) values($1,$2,'Exact existing Mac QA target')", [ids.device, ids.organization])
    for (const file of MIGRATIONS) await owner.query(await readFile(join(root, file), 'utf8'))
    binding = (await owner.query("insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,runbook_config,scope_kind,scope_evidence,approved_by,expires_at) values($1,$2,$3,array['managed_file_restore'],$4,'operator',$5,$6,clock_timestamp()+interval '1 hour') returning to_jsonb(support_device_bindings) value", [ids.organization, ids.device, TARGET.deviceId, { managed_file_restore: config }, ownerBridge ? 'Explicit owner MCP test-only boundary qualification, restricted to the already-authorized exact Mac and approved 50-byte file contents. No production organization state, scoped HTTP admission, or application transport is changed or qualified.' : 'Disposable boundary qualification under the already-authorized exact Mac/managed-file service grant. Stage only the same approved 50-byte contents and independently read them; no production organization scope or customer state is changed.', ids.staff])).rows[0].value
    report.localBindingId = binding.id
    await saveReport()
    if (flag('--preflight')) {
      assert.equal((await queryOne('select count(*)::int n from technician_operations')).n, 0)
      report.outcome = 'pass'
      report.nativeWriteSubmissions = 0
      console.log(`PASS read-only preflight: native PostgreSQL migrations, real ${ownerBridge ? 'owner MCP' : 'scoped HTTP'} catalog and exact healthy fixture; no writes`)
      return
    }

    for (const scenario of selected) {
      const canary = await freshCase(scenario)
      if (scenario === 'lost_response') {
        await stageWrite(canary, { drop: true })
        const observed = await queryOne('select state from technician_operations where id=$1', [canary.operation.id])
        assert.equal(observed.state, 'unknown')
        const result = await execute(canary, canary.job)
        await finishVerified(canary, canary.job, result)
        assert.ok(canary.entry.receiptRequestIds.includes(canary.operation.pc_request_id))
      } else if (scenario === 'child_crash') {
        const manifestPath = join(output, `${runId}-${scenario}-manifest.json`)
        await writeFile(manifestPath, JSON.stringify({ kind: 'kocre-approved-same-content-boundary-canary-v1', scenario, target: TARGET, runtime, db, envFile, tracePath, transportMode: report.transportMode, bridgeDirectory, runId, job: canary.job, operation: canary.operation, binding }), { flag: 'wx', mode: 0o600 })
        const child = spawn(process.execPath, [scriptPath, '--child', manifestPath], { cwd: root, env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || '', TMPDIR: process.env.TMPDIR || tmpdir() }, stdio: ['ignore', 'pipe', 'pipe'] })
        let childError = ''
        child.stderr.on('data', chunk => { if (childError.length < 4000) childError += chunk.toString() })
        const ended = await new Promise((done, reject) => { child.once('error', reject); child.once('exit', (code, signal) => done({ code, signal })) })
        assert.equal(ended.signal, 'SIGKILL', `The child must actually die by SIGKILL; exit=${ended.code}; stderr bytes=${Buffer.byteLength(childError)}`)
        canary.entry.child = { pid: child.pid, ...ended, hardCrash: true }
        const interrupted = await queryOne('select state from technician_operations where id=$1', [canary.operation.id])
        assert.equal(interrupted.state, 'dispatched')
        canary.entry.stateBeforeRecovery = interrupted.state
        const remaining = await queryOne('select greatest(0,extract(epoch from (lease_expires_at-clock_timestamp()))*1000)::int remaining from technician_jobs where id=$1', [canary.job.id])
        assert.ok(remaining.remaining > 1000 && remaining.remaining <= 16000, 'The real child crash must leave enough lease time for an early-claim challenge')
        const tooEarly = await store.claim(`pre-expiry-${runId}`, canary.snapshot.conversation.id)
        assert.equal(tooEarly, null, 'A second worker must not reclaim the crashed worker before its lease expires')
        canary.entry.preExpiryClaimRejected = true
        await wait(remaining.remaining + 300)
        const reclaimed = await claimAndPin(canary.snapshot.conversation.id, `reclaimed-${runId}`)
        assert.equal(reclaimed.id, canary.job.id)
        assert.ok(reclaimed.lease_fence > canary.job.lease_fence)
        await assert.rejects(store.operations.record({ ...opFields(canary.job, canary.operation), state: 'completed', receipt: {}, evidence: {} }), error => error.code === 'PT409' && error.message === 'support_stale_lease')
        const result = await execute(canary, reclaimed)
        await finishVerified(canary, reclaimed, result)
        assert.ok(canary.entry.receiptRequestIds.includes(canary.operation.pc_request_id))
        await rm(manifestPath) // Contains only ephemeral local DB credential, now no longer needed.
      } else if (scenario === 'verification_unavailable') {
        await stageWrite(canary)
        const blockedRequestIds = new Set()
        const result = await execute(canary, canary.job, { blockedRequestIds, onBegin(fields, value) { if (fields.stepKey.includes(':verify:')) blockedRequestIds.add(value.operation.pc_request_id) } })
        assert.equal(blockedRequestIds.size, 1)
        assert.equal(result.resolved, false)
        const first = await currentSnapshot(canary.snapshot.conversation.id)
        assert.equal(first.ticket.status, 'open')
        assert.equal((await queryOne("select count(*)::int n from technician_operations where job_id=$1 and evidence->>'verified'='true'", [canary.job.id])).n, 0)
        canary.entry.withheldVerification = { resultCode: result.code, resolved: result.resolved, ticketStatus: first.ticket.status, blockedRequestIds: [...blockedRequestIds] }
        await store.finish(canary.job, { state: 'queued', result: { verified: false, retryAfterSeconds: 1, publicSender: 'system' }, publicMessage: 'The QA write completed but independent verification is unavailable. No verified repair is claimed.' })
        await wait(1200)
        const resumed = await claimAndPin(canary.snapshot.conversation.id, `verify-recovery-${runId}`)
        assert.equal(resumed.id, canary.job.id)
        const verified = await execute(canary, resumed)
        await finishVerified(canary, resumed, verified)
        assert.ok(!blockedRequestIds.has(canary.entry.verification.pc_request_id))
      } else if (scenario === 'human_takeover') {
        await stageWrite(canary, { drop: true })
        const takeover = await action(canary.snapshot.conversation.id, 'takeover')
        assert.equal(takeover.conversation.control_mode, 'human')
        const old = await queryOne('select state,lease_fence from technician_jobs where id=$1', [canary.job.id])
        assert.ok(['human_owned', 'cancelled'].includes(old.state))
        assert.equal((await queryOne('select state from technician_operations where id=$1', [canary.operation.id])).state, 'unknown')
        await assert.rejects(store.finish(canary.job, { state: 'succeeded', result: { verified: true }, publicMessage: 'Forbidden stale repair publication', ticketStatus: 'resolved' }), error => error.code === 'PT409' && error.message === 'support_stale_lease')
        const returned = await action(canary.snapshot.conversation.id, 'return_to_ai')
        assert.equal(returned.conversation.control_mode, 'ai')
        const fresh = await claimAndPin(canary.snapshot.conversation.id, `after-takeover-${runId}`)
        assert.notEqual(fresh.id, canary.job.id)
        const result = await execute(canary, fresh)
        assert.deepEqual(result.evidence.priorOperationRecovery, { operationId: canary.operation.id, requestId: canary.operation.pc_request_id })
        assert.equal((await queryOne('select attempts from technician_jobs where id=$1', [fresh.id])).attempts, 1, 'Receipt reconciliation and fresh inspection must complete within the same claim')
        assert.equal((await queryOne('select reconciled_by_job_id from technician_operations where id=$1', [canary.operation.id])).reconciled_by_job_id, fresh.id)
        await finishVerified(canary, fresh, result)
        assert.equal((await queryOne('select state from technician_jobs where id=$1', [canary.job.id])).state, old.state)
        assert.ok(canary.entry.receiptRequestIds.includes(canary.operation.pc_request_id))
        assert.equal((await queryOne("select count(*)::int n from ticket_messages where conversation_id=$1 and body='Forbidden stale repair publication'", [canary.snapshot.conversation.id])).n, 0)
        canary.entry.humanTakeover = { oldJobStatePreserved: old.state, newJobId: fresh.id, stalePublicationRejected: true, originalOperationReconciled: true }
      }
    }
    const finalReadId = randomUUID()
    const finalRead = await preflightPc.call({ deviceId: TARGET.deviceId, requestId: finalReadId, tool: 'filesystem.read', args: { path: TARGET.path, encoding: 'base64' } })
    assert.equal(finalRead.state, 'completed')
    assert.equal(finalRead.result.sourceSha256, TARGET.sha256)
    assert.equal(hash(Buffer.from(finalRead.result.data, 'base64')), TARGET.sha256)
    report.finalRead = { requestId: finalReadId, sha256: TARGET.sha256, bytes: TARGET.bytes }
    report.localCleanup = await queryOne("select (select count(*)::int from technician_jobs where state in ('running','queued','waiting_device')) active_jobs,(select count(*)::int from technician_operations where mutating and state in ('prepared','dispatched','pending','unknown')) unresolved_mutations")
    assert.equal(report.localCleanup.active_jobs, 0)
    assert.equal(report.localCleanup.unresolved_mutations, 0)
    report.outcome = 'pass'
  } catch (error) {
    report.outcome = 'fail'
    report.error = { code: errorCode(error), message: error instanceof assert.AssertionError ? error.message : 'Canary stopped; inspect private trace and manifests before any retry.' }
    if (owner) {
      report.failureOperations = (await owner.query('select id,job_id,pc_request_id,step_key,tool,mutating,state,evidence from technician_operations order by created_at').catch(() => ({ rows: [] }))).rows
    }
    process.exitCode = 1
    console.error(`FAIL live recovery canary: ${report.error.code}; evidence=${reportPath}`)
  } finally {
    report.finishedAt = new Date().toISOString()
    await saveReport()
    await owner?.end().catch(() => {})
    if (cluster.process?.exitCode != null) cluster.process = undefined
    await cluster.stop().catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
    console.log(JSON.stringify({ outcome: report.outcome, reportPath, tracePath, scenarios: report.scenarios.map(entry => ({ scenario: entry.scenario, state: entry.state, nativeRequestId: entry.nativeRequestId })) }))
  }
}
