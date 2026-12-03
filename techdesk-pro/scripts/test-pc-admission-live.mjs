#!/usr/bin/env node
// Hosted scoped-service admission proof. This does not run a technician job.
// node scripts/test-pc-admission-live.mjs --dry-run
// node scripts/test-pc-admission-live.mjs --live [--pc-commit <deployed SHA>]
// Credentials are read only from the local, ignored technician service file.
// Reports contain no bearer, token hash, owner credential or raw device output.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { createPersonalCommandsClient, PersonalCommandsError } from '../lib/technician/personal-commands.js'
import { canonical, readManagedFile } from '../lib/technician/runbooks.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const ENV_PATH = path.join(ROOT, '.env.technician-service.local')
const REPORT_PATH = path.join(ROOT, 'docs/PC_SERVICE_ADMISSION_QA.json')
const DEVICE = '944ba56a-aa36-4e55-90d5-e3c143c5f5d5'
const WRONG_DEVICE = '11111111-1111-4111-8111-111111111111'
const OWNER_REQUEST = '0291d023-a4c6-40d9-bbe0-fd5dc15a43c3'
const FIXTURE = '/Users/komlankouhikocrecyolympe/kocre-qa/managed-config.json'
const EXPECTED_HEALTHY = '{"mode":"healthy","source":"kocre-qualification"}\n'
const EXPECTED_BROKEN = '{"mode":"broken","source":"kocre-qualification"}\n'
const TOOLS = ['filesystem.info', 'filesystem.read', 'filesystem.write', 'system.health', 'system.info']
const CASES = ['filtered-devices', 'filtered-native-catalog', 'own-health-call', 'own-health-receipt',
  'owner-call-conflict', 'owner-receipt-denied', 'fixture-metadata', 'fixture-broken-read',
  'wrong-target-denied', 'wrong-tool-denied', 'wrong-path-denied', 'wrong-content-denied', 'fixture-unchanged']
const hash = value => createHash('sha256').update(value).digest('hex')
const digest = value => hash(canonical(value))
const safeCode = value => /^[A-Z][A-Z0-9_]{1,79}$/.test(value || '') ? value : 'ADMISSION_CHECK_FAILED'

class AdmissionError extends Error {
  constructor(code) { super(code); this.code = code }
}
function requireCondition(condition, code) { if (!condition) throw new AdmissionError(code) }

function options(argv) {
  const result = { live: false, dryRun: false, pcCommit: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--live') result.live = true
    else if (argv[i] === '--dry-run') result.dryRun = true
    else if (argv[i] === '--pc-commit') result.pcCommit = argv[++i]
    else throw new AdmissionError('ARGUMENT_INVALID')
  }
  requireCondition(result.live !== result.dryRun, 'CHOOSE_LIVE_OR_DRY_RUN')
  requireCondition(result.pcCommit === null || /^[a-f0-9]{40}$/.test(result.pcCommit), 'PC_COMMIT_INVALID')
  return result
}

function sanitizedRequest(body) {
  if (body === undefined) return null
  return JSON.parse(JSON.stringify(body, (key, value) => key === 'principal' ? '<derived service principal redacted>' : value))
}

function completed(receipt) {
  requireCondition(receipt?.deviceId === DEVICE && receipt.state === 'completed' && receipt.pending === false && receipt.result &&
    !receipt.result.error && receipt.result.success !== false, 'NATIVE_RESULT_NOT_COMPLETED')
  return receipt.result
}

async function run(args) {
  const lockPath = REPORT_PATH + '.lock'
  let lock, report, currentCase, credential, runRecord
  let fixtureObserved = false
  const persist = async () => {
    const text = JSON.stringify(report, null, 2) + '\n'
    requireCondition(!credential || !text.includes(credential), 'SECRET_IN_REPORT_BLOCKED')
    const temp = REPORT_PATH + '.tmp'
    await fs.writeFile(temp, text, { mode: 0o600 })
    await fs.rename(temp, REPORT_PATH)
  }
  try {
    lock = await fs.open(lockPath, 'wx', 0o600)
    try { report = JSON.parse(await fs.readFile(REPORT_PATH, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw new AdmissionError('REPORT_READ_FAILED'); report = { schemaVersion: 1, runs: [] } }
    requireCondition(report.schemaVersion === 1 && Array.isArray(report.runs), 'REPORT_FORMAT_INVALID')
    // Deliberately parse only this task's explicitly authorized private file.
    // Never import its values into process.env or inspect other credentials.
    let configuration
    try { configuration = JSON.parse(await fs.readFile(ENV_PATH, 'utf8')) }
    catch { throw new AdmissionError('SERVICE_ENV_UNAVAILABLE') }
    const origin = configuration?.origin
    credential = configuration?.token
    configuration = undefined
    requireCondition(typeof credential === 'string' && /^pcs_v1_[A-Za-z0-9_-]{43}$/.test(credential), 'SERVICE_CREDENTIAL_INVALID')
    // The release task's private file is JSON {token,origin,grant}; the grant
    // and all other fields are ignored. Validate before placing origin in QA.
    let parsedOrigin
    try { parsedOrigin = new URL(origin) } catch { throw new AdmissionError('SERVICE_ORIGIN_INVALID') }
    requireCondition(parsedOrigin.protocol === 'https:' && !parsedOrigin.username && !parsedOrigin.password &&
      !parsedOrigin.search && !parsedOrigin.hash && parsedOrigin.pathname === '/', 'SERVICE_ORIGIN_INVALID')
    const source = await fs.readFile(new URL('../lib/technician/personal-commands.js', import.meta.url))
    runRecord = {
      runId: randomUUID(), startedAt: new Date().toISOString(), status: 'running',
      pcCommitSuppliedByRelease: args.pcCommit, adapterSha256: hash(source),
      deviceId: DEVICE, fixturePath: FIXTURE, origin,
      purpose: 'Hosted admission and receipt isolation; no technician job or authorized restoration.',
      expectedOwnerRequestId: OWNER_REQUEST,
      safety: 'All successful native calls are read-only. The one prohibited write uses the already observed broken bytes and must be refused before dispatch. No healthy content is submitted.',
      plannedCases: CASES, cases: [], requests: [],
    }
    report.runs.push(runRecord)
    await persist()

    const fetchImpl = async (url, init) => {
      const body = init.body === undefined ? undefined : JSON.parse(init.body)
      const route = new URL(url).pathname
      requireCondition(['GET', 'POST'].includes(init.method) && ['/admin/devices', '/mcp/hub', '/admin/call', '/admin/receipt'].includes(route), 'QA_ROUTE_NOT_ALLOWED')
      if (route === '/admin/call') {
        requireCondition(['system.health', 'filesystem.info', 'filesystem.read', 'filesystem.list', 'filesystem.write'].includes(body?.tool), 'QA_TOOL_NOT_ALLOWED')
        if (body.tool === 'filesystem.write') {
          requireCondition(currentCase?.id === 'wrong-content-denied' && fixtureObserved && body.deviceId === DEVICE &&
            body.args?.path === FIXTURE && body.args.content === EXPECTED_BROKEN && body.args.content !== EXPECTED_HEALTHY &&
            body.args.overwrite === true, 'QA_VALID_WRITE_BLOCKED')
        }
      }
      const item = {
        sequence: runRecord.requests.length + 1, case: currentCase?.id,
        startedAt: new Date().toISOString(), method: init.method, route,
        request: sanitizedRequest(body), wireBodySha256: init.body === undefined ? null : hash(init.body),
        credentials: 'Authorization omitted; caller principal redacted', status: 'prepared',
      }
      runRecord.requests.push(item)
      await persist()
      const started = performance.now()
      try {
        item.status = 'dispatched'
        const response = await fetch(url, init)
        const raw = await response.clone().text()
        requireCondition(Buffer.byteLength(raw) <= 1024 * 1024, 'QA_RESPONSE_TOO_LARGE')
        let value
        try { value = JSON.parse(raw) } catch { value = null }
        item.status = 'received'
        item.response = {
          httpStatus: response.status, bytes: Buffer.byteLength(raw), sha256: hash(raw),
          ...(value?.error?.code ? { errorCode: safeCode(value.error.code) } : {}),
          ...(typeof value?.effectOutcome === 'string' ? { effectOutcome: value.effectOutcome } : {}),
          ...(typeof value?.requestId === 'string' ? { requestId: value.requestId } : {}),
          ...(typeof value?.requestState === 'string' ? { requestState: value.requestState } : {}),
          ...(typeof value?.state === 'string' ? { state: value.state } : {}),
        }
        return response
      } catch (error) {
        item.status = 'unconfirmed'
        item.errorCode = error instanceof AdmissionError ? error.code : 'QA_TRANSPORT_FAILED'
        throw error
      } finally {
        item.latencyMs = Math.round(performance.now() - started)
        item.finishedAt = new Date().toISOString()
        await persist()
      }
    }
    const pc = createPersonalCommandsClient({ origin, serviceToken: credential, fetchImpl })
    async function check(id, action) {
      currentCase = { id, startedAt: new Date().toISOString(), status: 'running' }
      runRecord.cases.push(currentCase)
      await persist()
      try { currentCase.evidence = await action(); currentCase.status = 'pass' }
      catch (error) { currentCase.status = 'fail'; currentCase.errorCode = safeCode(error.code); throw error }
      finally { currentCase.finishedAt = new Date().toISOString(); await persist() }
      console.log(JSON.stringify({ case: id, status: currentCase.status, requests: runRecord.requests.length }))
    }
    async function denied(action, code, { notStarted = false } = {}) {
      let caught
      try { await action() } catch (error) { caught = error }
      requireCondition(caught instanceof PersonalCommandsError && caught.code === code, 'EXPECTED_REFUSAL_NOT_OBSERVED')
      if (notStarted) requireCondition(caught.effectOutcome === 'not_started', 'REFUSAL_NO_EFFECT_UNPROVEN')
      return { code: caught.code, stage: caught.stage, httpStatus: caught.status, effectOutcome: caught.effectOutcome }
    }
    const healthyRunbook = { path: FIXTURE, maxBytes: 1024, expectedContent: EXPECTED_HEALTHY,
      expectedBytes: Buffer.byteLength(EXPECTED_HEALTHY), expectedSha256: hash(EXPECTED_HEALTHY) }
    const healthRequestId = randomUUID()
    let healthResult, originalFile

    await check('filtered-devices', async () => {
      const devices = await pc.listDevices()
      requireCondition(devices.length === 1 && devices[0].id === DEVICE && devices[0].platform === 'darwin' && devices[0].status === 'online', 'DEVICE_SCOPE_UNEXPECTED')
      requireCondition(devices[0].capabilities.every(name => TOOLS.includes(name)), 'DEVICE_CAPABILITIES_TOO_BROAD')
      requireCondition(Object.keys(devices[0]).every(name => ['id', 'label', 'platform', 'status', 'lastSeen', 'capabilities'].includes(name)), 'DEVICE_METADATA_TOO_BROAD')
      return { deviceIds: devices.map(x => x.id), platform: devices[0].platform, status: devices[0].status, capabilities: devices[0].capabilities, resultSha256: digest(devices) }
    })
    await check('filtered-native-catalog', async () => {
      const catalog = await pc.capabilities(DEVICE)
      const names = catalog.tools.map(x => x.name).sort()
      requireCondition(JSON.stringify(names) === JSON.stringify(TOOLS), 'CATALOG_SCOPE_UNEXPECTED')
      requireCondition(catalog.serviceScope?.deviceId === DEVICE && JSON.stringify([...catalog.serviceScope.toolNames].sort()) === JSON.stringify(TOOLS), 'CATALOG_GRANT_UNVERIFIED')
      return { deviceId: catalog.device.id, catalogSource: catalog.catalogSource, toolNames: names,
        grantId: catalog.serviceScope.grantId, expiresAt: catalog.serviceScope.expiresAt, resultSha256: digest(catalog) }
    })
    await check('own-health-call', async () => {
      healthResult = completed(await pc.call({ deviceId: DEVICE, requestId: healthRequestId, tool: 'system.health', args: {} }))
      requireCondition(healthResult.ok === true, 'HEALTH_NOT_OK')
      return { requestId: healthRequestId, state: 'completed', ok: true, resultSha256: digest(healthResult) }
    })
    await check('own-health-receipt', async () => {
      const result = completed(await pc.receipt({ deviceId: DEVICE, requestId: healthRequestId }))
      requireCondition(digest(result) === digest(healthResult), 'OWN_RECEIPT_RESULT_MISMATCH')
      return { requestId: healthRequestId, state: 'completed', sameResult: true, resultSha256: digest(result) }
    })
    await check('owner-call-conflict', () => denied(() => pc.call({ deviceId: DEVICE, requestId: OWNER_REQUEST, tool: 'system.health', args: {} }), 'DEVICE_REQUEST_ID_CONFLICT', { notStarted: true }))
    await check('owner-receipt-denied', () => denied(() => pc.receipt({ deviceId: DEVICE, requestId: OWNER_REQUEST }), 'DEVICE_REQUEST_OWNER_MISMATCH'))
    await check('fixture-metadata', async () => {
      const requestId = randomUUID()
      const result = completed(await pc.call({ deviceId: DEVICE, requestId, tool: 'filesystem.info', args: { path: FIXTURE } }))
      requireCondition(result.path === FIXTURE && result.type === 'file' && result.size === 49, 'FIXTURE_METADATA_UNEXPECTED')
      return { requestId, path: result.path, type: result.type, bytes: result.size, resultSha256: digest(result) }
    })
    await check('fixture-broken-read', async () => {
      const requestId = randomUUID()
      const result = completed(await pc.call({ deviceId: DEVICE, requestId, tool: 'filesystem.read', args: { path: FIXTURE, encoding: 'base64' } }))
      originalFile = readManagedFile(result, healthyRunbook)
      requireCondition(originalFile.bytes === 49 && originalFile.matches === false && originalFile.sha256 === hash(EXPECTED_BROKEN) &&
        Buffer.from(result.data, 'base64').equals(Buffer.from(EXPECTED_BROKEN)), 'FIXTURE_NOT_EXPECTED_BROKEN')
      fixtureObserved = true
      return { requestId, ...originalFile, mode: 'broken', source: 'kocre-qualification', encoding: 'base64', resultSha256: digest(result) }
    })
    await check('wrong-target-denied', () => denied(() => pc.call({ deviceId: WRONG_DEVICE, requestId: randomUUID(), tool: 'system.health', args: {} }), 'SERVICE_SCOPE_DENIED', { notStarted: true }))
    await check('wrong-tool-denied', () => denied(() => pc.call({ deviceId: DEVICE, requestId: randomUUID(), tool: 'filesystem.list', args: { path: path.dirname(FIXTURE), depth: 1, limit: 1 } }), 'SERVICE_SCOPE_DENIED', { notStarted: true }))
    await check('wrong-path-denied', () => denied(() => pc.call({ deviceId: DEVICE, requestId: randomUUID(), tool: 'filesystem.read', args: { path: FIXTURE + '.not-approved', encoding: 'base64' } }), 'SERVICE_SCOPE_DENIED', { notStarted: true }))
    await check('wrong-content-denied', async () => {
      const requestId = randomUUID()
      const result = await denied(() => pc.call({ deviceId: DEVICE, requestId, tool: 'filesystem.write', args: {
        path: FIXTURE, content: EXPECTED_BROKEN, overwrite: true, operationId: `kocre-${requestId}-managed-file-restore-v1`,
      } }), 'SERVICE_SCOPE_DENIED', { notStarted: true })
      const receipt = await denied(() => pc.receipt({ deviceId: DEVICE, requestId }), 'DEVICE_REQUEST_UNKNOWN')
      return { requestId, ...result, receipt, durableRequestAbsent: true, submittedContentSha256: hash(EXPECTED_BROKEN) }
    })
    await check('fixture-unchanged', async () => {
      const requestId = randomUUID()
      const result = completed(await pc.call({ deviceId: DEVICE, requestId, tool: 'filesystem.read', args: { path: FIXTURE, encoding: 'base64' } }))
      const observation = readManagedFile(result, healthyRunbook)
      requireCondition(observation.sha256 === originalFile.sha256 && observation.bytes === 49 && observation.matches === false, 'FIXTURE_CHANGED_DURING_ADMISSION')
      return { requestId, ...observation, unchanged: true, independentReadback: true, resultSha256: digest(result) }
    })
    runRecord.status = 'pass'
    runRecord.conclusion = 'Hosted scoped admission and principal isolation passed. The 49-byte fixture remains broken and unchanged. No restoration or technician-job success is claimed.'
  } catch (error) {
    if (runRecord) { runRecord.status = 'fail'; runRecord.errorCode = safeCode(error.code) }
    else throw error
    process.exitCode = 1
  } finally {
    if (runRecord) {
      runRecord.finishedAt = new Date().toISOString()
      runRecord.counts = { planned: CASES.length, pass: runRecord.cases.filter(x => x.status === 'pass').length,
        fail: runRecord.cases.filter(x => x.status === 'fail').length, notRun: CASES.length - runRecord.cases.length }
      await persist()
      console.log(JSON.stringify({ status: runRecord.status, runId: runRecord.runId, counts: runRecord.counts,
        errorCode: runRecord.errorCode ?? null, report: path.relative(ROOT, REPORT_PATH) }))
    }
    if (lock) { await lock.close(); await fs.unlink(lockPath).catch(() => {}) }
  }
}

try {
  const args = options(process.argv.slice(2))
  if (args.dryRun) {
    console.log(JSON.stringify({ mode: 'dry-run', networkRequests: 0, credentialFilesRead: 0,
      deviceId: DEVICE, fixturePath: FIXTURE, cases: CASES, report: path.relative(ROOT, REPORT_PATH),
      note: 'Wait for the coordinating release task to confirm cloud READY before --live.' }, null, 2))
  } else await run(args)
} catch (error) {
  console.error(JSON.stringify({ status: 'blocked', code: safeCode(error.code) }))
  process.exitCode = 1
}
