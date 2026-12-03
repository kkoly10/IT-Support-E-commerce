// Hosted qualification for the ONE existing ordinary internal-QA customer.
// This exercises an isolated macOS runtime, not a public/fresh Windows installer.
// Run only after the guarded database release, app release and hub configuration.
//
// KOCRE_ACTIVATION_QA_DIR=/private/existing-activation-fixture \
// KOCRE_AUTOMATIC_QA_DIR=/private/managed-enrollment/customer \
//   node scripts/qualify-automatic-enrollment-customer.mjs prepare|inspect|verify|disconnect
//
// The actual UI request is flushed to disk before network delivery. A later
// process restores only that nonsecret request into the normal retry UI. It
// never exports a browser session, adopts a similarly named record, creates a
// replacement enrollment, or requests staff/owner credentials.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const AUTOMATIC_QA = Object.freeze({
  version: 1, task: 'kocre-automatic-enrollment-20261203', activationTask: 'kocre-customer-activation-20261203',
  base: 'https://kocreit.com', hubOrigin: 'https://personal-commands-connection.vercel.app', integrationId: 'kocre-production',
  project: 'ibmdgjfhuxlxmyejqqdx', email: 'activation-qa-20261203@kocre.test',
  userId: '28c27c2d-1f66-4f82-825a-0e823ef5a039', organizationId: '4650f892-80da-404c-a17a-0b1e10ea5eb1',
  orderId: 'c8da0a35-7766-48d9-9af5-3937284db55d', name: 'Automatic enrollment QA — Mac runtime', platform: 'darwin',
})
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const actions = ['register', 'prepare_setup', 'download_setup', 'reconcile_setup', 'disconnect']
const requestKey = `kocre:computer-request:v1:client:${AUTOMATIC_QA.userId}:${AUTOMATIC_QA.organizationId}`
const sha256 = value => createHash('sha256').update(value).digest('hex')
class QaFailure extends Error { constructor(code) { super(code); this.code = code } }
function need(condition, code) { if (!condition) throw new QaFailure(code) }
function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())
}
function equalRequest(a, b) {
  return Boolean(a && b && exactKeys(a, Object.keys(b)) && Object.keys(b).every(key => a[key] === b[key]))
}

export function validateActivationFixture(fixture) {
  need(fixture?.task === AUTOMATIC_QA.activationTask && fixture.project === AUTOMATIC_QA.project
    && fixture.email === AUTOMATIC_QA.email && fixture.userId === AUTOMATIC_QA.userId
    && fixture.organizationId === AUTOMATIC_QA.organizationId && fixture.orderId === AUTOMATIC_QA.orderId,
  'activation_fixture_identity_mismatch')
  need(typeof fixture.password === 'string' && fixture.password.length >= 32, 'activation_fixture_password_missing')
}

export function newAutomaticQaState(now = new Date().toISOString()) {
  return { version: AUTOMATIC_QA.version, task: AUTOMATIC_QA.task, base: AUTOMATIC_QA.base,
    hubOrigin: AUTOMATIC_QA.hubOrigin, integrationId: AUTOMATIC_QA.integrationId,
    project: AUTOMATIC_QA.project, userId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId,
    orderId: AUTOMATIC_QA.orderId, name: AUTOMATIC_QA.name, platform: AUTOMATIC_QA.platform,
    createdAt: now, updatedAt: now, registrationRequest: null, setupRequest: null,
    enrollmentId: null, deviceId: null, pendingRequest: null, connection: null, lastObserved: null }
}

export function validateQaRequest(request, state) {
  need(actions.includes(request?.action), 'unexpected_customer_action')
  if (request.action === 'register') {
    need(exactKeys(request, ['action', 'requestId', 'name', 'platform', 'serviceOrderId'])
      && uuid.test(request.requestId || '') && request.name === AUTOMATIC_QA.name
      && request.platform === AUTOMATIC_QA.platform && request.serviceOrderId === AUTOMATIC_QA.orderId,
    'registration_payload_mismatch')
    need(!state.registrationRequest || equalRequest(request, state.registrationRequest), 'registration_replay_changed')
    need(!state.enrollmentId || Boolean(state.registrationRequest), 'registration_identity_missing')
  } else {
    need(uuid.test(state.enrollmentId || '') && request.enrollmentId === state.enrollmentId, 'enrollment_target_mismatch')
    if (request.action === 'prepare_setup') {
      need(exactKeys(request, ['action', 'requestId', 'enrollmentId']) && uuid.test(request.requestId || ''), 'setup_payload_mismatch')
      need(!state.setupRequest || equalRequest(request, state.setupRequest), 'setup_replay_changed')
    } else need(exactKeys(request, ['action', 'enrollmentId']), 'customer_payload_mismatch')
  }
  return request
}

export function validateAutomaticQaState(state) {
  const template = newAutomaticQaState()
  need(exactKeys(state, Object.keys(template)), 'saved_state_shape_mismatch')
  for (const key of ['version', 'task', 'base', 'hubOrigin', 'integrationId', 'project', 'userId', 'organizationId', 'orderId', 'name', 'platform']) {
    need(state[key] === template[key], 'saved_state_identity_mismatch')
  }
  need(state.enrollmentId === null || uuid.test(state.enrollmentId), 'saved_enrollment_invalid')
  need(state.deviceId === null || uuid.test(state.deviceId), 'saved_device_invalid')
  need(!state.enrollmentId || state.registrationRequest, 'saved_registration_missing')
  for (const request of [state.registrationRequest, state.setupRequest, state.pendingRequest]) if (request) validateQaRequest(request, state)
  need(!state.registrationRequest || state.registrationRequest.action === 'register', 'saved_registration_invalid')
  need(!state.setupRequest || state.setupRequest.action === 'prepare_setup', 'saved_setup_invalid')
  if (state.connection) need(exactKeys(state.connection, ['filename', 'sha256', 'expiresAt', 'savedAt'])
    && state.connection.filename === 'connection.pcdevice' && /^[a-f0-9]{64}$/.test(state.connection.sha256)
    && Number.isSafeInteger(state.connection.expiresAt) && state.enrollmentId, 'saved_connection_invalid')
  return state
}

export function pendingQaRequest(mode, state) {
  validateAutomaticQaState(state)
  // Disconnect is itself the durable fence for any in-flight invitation. Once
  // the exact registration receipt is known, cancellation need not replay an
  // expired/unknown setup action first. The original registration and issue
  // UUIDs stay saved; we never infer an enrollment from its display name.
  if (mode === 'disconnect' && state.enrollmentId && state.pendingRequest) {
    return { action: 'disconnect', enrollmentId: state.enrollmentId }
  }
  return state.pendingRequest
}

export function validateConnectionFile(value, state, { now = Date.now(), requireLive = true } = {}) {
  need(exactKeys(value, ['protocolVersion', 'url', 'invitation', 'expiresAt', 'platform', 'organizationId', 'enrollmentId'])
    && value.protocolVersion === 2 && value.url === AUTOMATIC_QA.hubOrigin
    && value.organizationId === AUTOMATIC_QA.organizationId && value.enrollmentId === state.enrollmentId
    && value.platform === AUTOMATIC_QA.platform && /^[A-Za-z0-9_-]{43}$/.test(value.invitation || '')
    && Number.isSafeInteger(value.expiresAt) && (!requireLive || value.expiresAt > now), 'connection_file_identity_or_expiry_invalid')
  if (state.connection) need(value.expiresAt === state.connection.expiresAt, 'connection_file_immutable_expiry_changed')
  return value
}

export function redactedComputer(computer) {
  if (!computer) return null
  const select = (value, allowed, fallback = 'unknown') => allowed.includes(value) ? value : fallback
  const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null
  return {
    enrollmentId: uuid.test(computer.id || '') ? computer.id : null,
    deviceId: uuid.test(computer.deviceId || '') ? computer.deviceId : null,
    status: select(computer.status, ['requested', 'verified', 'revoked']),
    verificationSource: select(computer.verificationSource, ['staff', 'hub_enrollment'], null),
    setupPhase: select(computer.setup?.phase, ['not_prepared', 'preparing', 'invited', 'consumed', 'verified', 'expired', 'disconnecting', 'revoked']),
    connectionState: select(computer.connection?.state, ['pending', 'online', 'offline', 'unavailable']),
    connectionCheckedAt: date(computer.connection?.checkedAt), lastSeenAt: date(computer.connection?.lastSeenAt),
    grantState: select(computer.setup?.grant?.state, ['none', 'pending', 'active', 'expired', 'revoked', 'disconnecting', 'unavailable']),
    grantExpiresAt: date(computer.setup?.grant?.expiresAt),
    supportState: select(computer.support?.state, ['available', 'unavailable', 'paused', 'expired']),
    runbooks: (computer.support?.runbooks || []).filter(value => value === 'health_diagnostics' || value === 'managed_file_restore'),
    publicInstallerAvailable: computer.setup?.runtime?.available === true,
  }
}

async function privateFile(filename, { optional = false } = {}) {
  let stat
  try { stat = await lstat(filename) } catch (error) { if (optional && error.code === 'ENOENT') return null; throw error }
  need(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'private_file_permissions_invalid')
  return readFile(filename, 'utf8')
}
async function durableWrite(filename, contents) {
  await privateFile(filename, { optional: true })
  const temporary = `${filename}.${randomUUID()}.tmp`
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  try { await file.writeFile(contents); await file.sync() } finally { await file.close() }
  await rename(temporary, filename)
  const directory = await open(path.dirname(filename), constants.O_RDONLY)
  try { await directory.sync() } finally { await directory.close() }
}
async function acquireLock(filename) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const file = await open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
      await file.writeFile(JSON.stringify({ task: AUTOMATIC_QA.task, host: hostname(), pid: process.pid }) + '\n')
      await file.sync(); await file.close()
      return async () => { await unlink(filename).catch(() => {}) }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const saved = JSON.parse(await privateFile(filename))
      need(saved.task === AUTOMATIC_QA.task && saved.host === hostname() && Number.isSafeInteger(saved.pid) && saved.pid > 0, 'qa_lock_unrecognized')
      let running = true
      try { process.kill(saved.pid, 0) } catch (probe) { if (probe.code === 'ESRCH') running = false }
      need(!running, 'another_qualification_process_is_running')
      await unlink(filename)
    }
  }
  throw new QaFailure('qa_lock_unavailable')
}
async function bounded(promise, milliseconds = 8000) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new QaFailure('browser_close_timeout')), milliseconds) })]) }
  finally { clearTimeout(timer) }
}

export async function main(mode = process.argv[2]) {
  const checks = [], errors = [], getBodies = [], requestUrls = [], browserMessages = [], downloads = []
  const secrets = new Set(), background = new Set()
  let output, statePath, state, fixture, page, browser, server, releaseLock, actionInProgress, routeFailure
  let stage = 'preflight', loggedIn = false
  const pass = (name, evidence = {}) => { checks.push({ name, passed: true, ...evidence }); console.log(`PASS: ${name}`) }
  const persist = async () => { state.updatedAt = new Date().toISOString(); validateAutomaticQaState(state); await durableWrite(statePath, JSON.stringify(state, null, 2) + '\n') }
  const remember = promise => { background.add(promise); promise.finally(() => background.delete(promise)).catch(() => {}); return promise }
  function noSecret(value) {
    const content = typeof value === 'string' ? value : JSON.stringify(value)
    need(![...secrets].some(secret => content.includes(secret)) && !/pc[iso]?_v1_[A-Za-z0-9_-]{20,}/.test(content)
      && !/"(?:invitation|invitationHash|invitation_hash|enrollmentToken|deviceSecret|tokenSha256)"\s*:/.test(content),
    'secret_exposed_outside_connection_handoff')
  }
  async function privacyCheck() {
    await Promise.all([...background])
    noSecret(await page.evaluate(() => ({ html: document.documentElement.outerHTML,
      inputs: [...document.querySelectorAll('input,textarea')].map(element => element.value),
      session: Object.fromEntries(Object.entries(sessionStorage)), local: Object.fromEntries(Object.entries(localStorage)) })))
    for (const content of [...getBodies, ...requestUrls, ...browserMessages]) noSecret(content)
    need(errors.length === 0, 'customer_browser_runtime_error')
  }
  async function activationSnapshot() {
    const response = await page.request.get(AUTOMATIC_QA.base + '/api/client-activation', { timeout: 20000 })
    need(response.status() === 200, 'activation_readback_failed')
    const result = await response.json(); getBodies.push(JSON.stringify(result)); noSecret(result)
    need(result.viewerId === AUTOMATIC_QA.userId && result.organization?.id === AUTOMATIC_QA.organizationId, 'signed_in_customer_identity_mismatch')
    need((result.organization.isInternalTest ?? result.organization.is_internal_test) === true
      && result.organization.clientStatus === 'active' && result.organization.supportReady === false, 'qa_account_scope_changed')
    const order = result.orders?.find(item => item.id === AUTOMATIC_QA.orderId)
    need(order?.status === 'active' && order.is_internal_test === true && order.accepted_by === AUTOMATIC_QA.userId
      && order.authorized_signer_user_id === AUTOMATIC_QA.userId && order.activation_mode === 'acceptance'
      && order.setup_ready === false && !order.payment_verified_at && !order.agreement_verified_at, 'qa_order_scope_changed')
    return result
  }
  async function inventory() {
    const response = await page.request.get(AUTOMATIC_QA.base + '/api/computers', { timeout: 25000 })
    need(response.status() === 200, 'computer_readback_failed')
    const result = await response.json(); getBodies.push(JSON.stringify(result)); noSecret(result)
    need(result.viewerId === AUTOMATIC_QA.userId && result.organization?.id === AUTOMATIC_QA.organizationId
      && Array.isArray(result.computers) && result.orders?.some(order => order.id === AUTOMATIC_QA.orderId && order.status === 'active'), 'computer_inventory_scope_mismatch')
    const named = result.computers.filter(computer => computer.name === AUTOMATIC_QA.name)
    need(named.length <= 1, 'duplicate_qa_computers_detected')
    const computer = state.enrollmentId ? result.computers.find(item => item.id === state.enrollmentId) : null
    if (state.enrollmentId) need(computer && named[0]?.id === state.enrollmentId
      && computer.platform === AUTOMATIC_QA.platform && computer.basis === 'service_order', 'saved_computer_identity_mismatch')
    else need(!named.length || Boolean(state.registrationRequest), 'untracked_qa_computer_requires_review')
    if (computer) {
      need(!state.deviceId || computer.deviceId === state.deviceId, 'verified_device_identity_changed')
      need(computer.setup?.runtime?.available !== true, 'unexpected_public_installer_release')
      need((computer.support?.runbooks || []).every(value => value === 'health_diagnostics'), 'unexpected_computer_support_scope')
    }
    return { result, computer }
  }
  const card = () => page.getByRole('article').filter({ has: page.getByRole('heading', { name: AUTOMATIC_QA.name, exact: true }) })
  async function waitReady() {
    await page.getByRole('heading', { name: 'Your computers', exact: true }).waitFor({ timeout: 30000 })
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Refresh status' && !button.disabled), null, { timeout: 30000 })
  }
  async function restorePending() {
    need(state.pendingRequest, 'saved_retry_missing')
    validateQaRequest(state.pendingRequest, state)
    await page.evaluate(({ key, saved }) => sessionStorage.setItem(key, JSON.stringify(saved)), {
      key: requestKey, saved: { version: 1, viewerId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId, request: state.pendingRequest },
    })
    await page.reload(); await waitReady()
    return page.getByRole('button', { name: 'Retry same request', exact: true })
  }
  async function perform(action, button) {
    actionInProgress = action; routeFailure = null
    const beforeDownloads = downloads.length
    const responsePromise = page.waitForResponse(response => {
      const location = new URL(response.url())
      if (location.origin !== AUTOMATIC_QA.base || location.pathname !== '/api/computers' || response.request().method() !== 'POST') return false
      try { return response.request().postDataJSON()?.action === action } catch { return false }
    }, { timeout: 80000 })
    responsePromise.catch(() => {})
    await button.click({ timeout: 30000 })
    let response
    try { response = await responsePromise } catch { throw routeFailure || new QaFailure('customer_request_outcome_unconfirmed') }
    need(!routeFailure, 'customer_request_guard_failed')
    need(response.status() === 200, `customer_request_refused_${response.status()}`)
    const body = await response.json()
    if (typeof body?.installation?.invitation === 'string') secrets.add(body.installation.invitation)
    need(body?.success === true && uuid.test(body.computer?.id || '') && body.computer.name === AUTOMATIC_QA.name
      && body.computer.platform === AUTOMATIC_QA.platform, 'customer_action_receipt_invalid')
    if (action === 'register') {
      need(!state.enrollmentId || state.enrollmentId === body.computer.id, 'registration_receipt_identity_changed')
      state.enrollmentId = body.computer.id; await persist()
    } else need(body.computer.id === state.enrollmentId, 'customer_receipt_target_mismatch')
    if (body.installation) {
      need(['prepare_setup', 'download_setup'].includes(action), 'unexpected_installation_handoff')
      validateConnectionFile(body.installation, state)
      const deadline = Date.now() + 10000
      while (downloads.length === beforeDownloads && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
      need(downloads.length === beforeDownloads + 1, 'browser_connection_download_missing')
      const download = downloads[beforeDownloads]
      need(download.suggestedFilename() === `kocre-support-${state.enrollmentId}.pcdevice`, 'browser_download_filename_mismatch')
      const stream = await download.createReadStream(); need(stream, 'browser_download_unreadable')
      const chunks = []; let bytes = 0
      for await (const chunk of stream) { bytes += chunk.length; need(bytes <= 4096, 'browser_download_too_large'); chunks.push(chunk) }
      const contents = Buffer.concat(chunks).toString('utf8')
      const connection = validateConnectionFile(JSON.parse(contents), state)
      need(Object.keys(connection).every(key => connection[key] === body.installation[key]), 'browser_download_handoff_mismatch')
      const digest = sha256(contents)
      need(!state.connection || state.connection.sha256 === digest, 'connection_file_replay_changed')
      await durableWrite(path.join(output, 'connection.pcdevice'), contents)
      state.connection = { filename: 'connection.pcdevice', sha256: digest, expiresAt: connection.expiresAt, savedAt: new Date().toISOString() }
      await persist(); await download.delete()
      pass('connection file downloaded through customer UI with exact tenant and enrollment binding', { enrollmentId: state.enrollmentId, mode: '0600', expiresAt: new Date(connection.expiresAt).toISOString() })
    } else if (['prepare_setup', 'download_setup'].includes(action)) {
      need(['consumed', 'verified', 'expired', 'revoked', 'disconnecting'].includes(body.computer.setup?.phase), 'connection_file_outcome_unconfirmed')
      pass('saved setup request reconciled its current state without issuing a replacement invitation', { phase: body.computer.setup.phase })
    }
    await page.waitForFunction(key => sessionStorage.getItem(key) === null, requestKey, { timeout: 30000 })
    await waitReady()
    const current = await inventory()
    state.pendingRequest = null; state.lastObserved = redactedComputer(current.computer); await persist()
    actionInProgress = null
    await privacyCheck()
    return current.computer
  }
  async function reconcile(computer) {
    need(computer?.setup?.canReconcile, 'computer_reconciliation_unavailable')
    const label = computer.status === 'requested' ? 'Check installation' : computer.setup.phase === 'disconnecting' ? 'Confirm disconnection' : 'Check setup status'
    return perform('reconcile_setup', card().getByRole('button', { name: label, exact: true }))
  }
  async function screenshot(name) {
    await privacyCheck()
    const filename = path.join(output, name + '.png')
    await page.screenshot({ path: filename, fullPage: true }); await chmod(filename, 0o600)
  }
  try {
    need(['prepare', 'inspect', 'verify', 'disconnect'].includes(mode), 'choose_prepare_inspect_verify_or_disconnect')
    output = process.env.KOCRE_AUTOMATIC_QA_DIR
    const activationDirectory = process.env.KOCRE_ACTIVATION_QA_DIR
    need(output && path.isAbsolute(output) && activationDirectory && path.isAbsolute(activationDirectory)
      && path.resolve(output) !== path.resolve(activationDirectory), 'separate_absolute_private_qa_directories_required')
    await mkdir(output, { recursive: true, mode: 0o700 })
    const directory = await lstat(output)
    need(directory.isDirectory() && !directory.isSymbolicLink(), 'qa_directory_invalid')
    await chmod(output, 0o700)
    releaseLock = await acquireLock(path.join(output, 'qualification.lock'))
    fixture = JSON.parse(await privateFile(path.join(activationDirectory, 'private-fixture.json')))
    validateActivationFixture(fixture); secrets.add(fixture.password)
    statePath = path.join(output, 'private-state.json')
    const previous = await privateFile(statePath, { optional: true })
    state = previous ? validateAutomaticQaState(JSON.parse(previous)) : newAutomaticQaState()
    await persist()
    const savedFile = await privateFile(path.join(output, 'connection.pcdevice'), { optional: true })
    if (savedFile) {
      const connection = validateConnectionFile(JSON.parse(savedFile), state, { requireLive: false })
      secrets.add(connection.invitation)
      need(!state.connection || state.connection.sha256 === sha256(savedFile), 'saved_connection_file_changed')
    }
    const { chromium } = await import('playwright')
    server = await chromium.launchServer({ headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'],
    })
    browser = await chromium.connect(server.wsEndpoint())
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, acceptDownloads: true })
    page = await context.newPage()
    page.on('pageerror', error => { browserMessages.push(error.message); errors.push({ source: 'pageerror', fingerprint: sha256(error.message) }) })
    page.on('console', message => browserMessages.push(message.text()))
    page.on('request', request => requestUrls.push(request.url()))
    page.on('download', download => downloads.push(download))
    page.on('response', response => {
      if (response.request().method() === 'GET' && new URL(response.url()).pathname.startsWith('/api/')) {
        remember(response.text().then(body => { getBodies.push(body) }).catch(() => {}))
      }
    })
    await page.route('**/api/computers', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      try {
        const location = new URL(route.request().url())
        need(location.origin === AUTOMATIC_QA.base && location.pathname === '/api/computers' && !location.search, 'customer_mutation_origin_mismatch')
        const request = route.request().postDataJSON()
        need(mode !== 'inspect' && request?.action === actionInProgress, 'unscheduled_customer_mutation')
        validateQaRequest(request, state)
        need(!state.pendingRequest || equalRequest(request, state.pendingRequest), 'pending_request_changed')
        if (request.action === 'register' && !state.registrationRequest) state.registrationRequest = request
        if (request.action === 'prepare_setup' && !state.setupRequest) state.setupRequest = request
        state.pendingRequest = request
        await persist() // Must finish, including fsync, before allowing delivery.
        return route.continue()
      } catch (error) {
        routeFailure = error instanceof QaFailure ? error : new QaFailure('request_durability_failed')
        return route.abort('failed')
      }
    })
    stage = 'ordinary_customer_login'
    await page.goto(AUTOMATIC_QA.base + '/login?' + new URLSearchParams({ next: '/portal/computers' }))
    await page.getByLabel('Email', { exact: true }).fill(fixture.email)
    await page.getByLabel('Password', { exact: true }).fill(fixture.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL(url => url.origin === AUTOMATIC_QA.base && url.pathname === '/portal/computers', { timeout: 30000 })
    loggedIn = true; await waitReady(); await activationSnapshot()
    pass('normal customer login matches the exact active internal QA account and accepted order')
    stage = mode
    let { result, computer } = await inventory()
    const resume = pendingQaRequest(mode, state)
    if (resume && !equalRequest(resume, state.pendingRequest)) {
      const supersededAction = state.pendingRequest.action
      state.pendingRequest = resume; await persist()
      pass('exact enrollment cancellation supersedes interrupted setup while preserving original request identifiers', { supersededAction })
    }
    if (mode !== 'inspect' && state.pendingRequest) {
      const pendingAction = state.pendingRequest.action
      computer = await perform(pendingAction, await restorePending())
      pass('saved customer request resumed with its original payload and identity', { action: pendingAction })
    }
    if (mode === 'prepare') {
      if (!state.enrollmentId) {
        need(result.canRegister === true && result.setup?.mode === 'automatic', 'automatic_qa_registration_unavailable')
        need(!state.registrationRequest, 'registration_receipt_requires_original_retry')
        await page.getByLabel('Computer name', { exact: true }).fill(AUTOMATIC_QA.name)
        await page.getByLabel('Operating system', { exact: true }).selectOption(AUTOMATIC_QA.platform)
        await page.getByLabel('Service for this computer', { exact: true }).selectOption(AUTOMATIC_QA.orderId)
        computer = await perform('register', page.getByRole('button', { name: 'Request computer setup', exact: true }))
      }
      need(computer && computer.status !== 'revoked' && computer.setup?.phase !== 'expired', 'qa_enrollment_terminal_no_replacement_created')
      if (computer.status !== 'verified') {
        if (computer.setup?.canDownload) computer = await perform('download_setup', card().getByRole('button', { name: 'Download connection file again', exact: true }))
        else if (computer.setup?.canPrepare) computer = await perform('prepare_setup', card().getByRole('button', { name: 'Prepare connection file', exact: true }))
        else if (computer.setup?.canReconcile) computer = await reconcile(computer)
        else throw new QaFailure('qa_connection_preparation_unavailable')
      }
      need(state.connection || computer.status === 'verified', 'connection_download_not_confirmed')
      pass('one stable QA computer registration is used across retries', { enrollmentId: state.enrollmentId })
    } else if (mode === 'verify') {
      need(computer && computer.status !== 'revoked', 'qa_computer_not_available_for_verification')
      computer = await reconcile(computer)
      need(computer.status === 'verified' && computer.verificationSource === 'hub_enrollment'
        && computer.setup?.phase === 'verified' && uuid.test(computer.deviceId || ''), 'automatic_hub_identity_not_verified')
      need(!state.deviceId || state.deviceId === computer.deviceId, 'verified_device_identity_changed')
      state.deviceId = computer.deviceId; await persist()
      pass('managed runtime identity verified through the tenant-bound hub proof', { enrollmentId: state.enrollmentId, deviceId: state.deviceId })
      need(computer.connection?.state === 'online', 'managed_runtime_not_online')
      pass('the exact verified runtime is currently online')
      const grant = computer.setup?.grant
      if (grant?.state === 'active') need(Number.isFinite(Date.parse(grant.expiresAt)) && Date.parse(grant.expiresAt) > Date.now(), 'diagnostic_grant_expiry_invalid')
      if (computer.support?.state === 'available') need(grant?.state === 'active'
        && computer.support.runbooks?.length === 1 && computer.support.runbooks[0] === 'health_diagnostics', 'support_available_without_exact_health_grant')
      pass('identity, finite diagnostic grant and usable support remain separate observations', {
        grantState: redactedComputer(computer).grantState, supportState: redactedComputer(computer).supportState,
        runbooks: redactedComputer(computer).runbooks, grantRequestedByThisScript: false,
      })
    } else if (mode === 'disconnect') {
      need(computer, 'no_registered_qa_computer_to_disconnect')
      if (computer.status !== 'revoked') {
        const requested = computer.status === 'requested'
        await card().getByRole('button', { name: requested ? 'Cancel setup' : 'Disconnect computer', exact: true }).click()
        computer = await perform('disconnect', card().getByRole('button', { name: requested ? 'Confirm cancellation' : 'Confirm disconnect', exact: true }))
      }
      need(computer.status === 'revoked' && computer.canDisconnect === false && computer.support?.state !== 'available', 'local_disconnect_not_confirmed')
      pass('customer disconnect blocks local Kocre work', { enrollmentId: state.enrollmentId })
      if (computer.setup?.phase === 'disconnecting') computer = await reconcile(computer)
      need(computer.setup?.phase === 'revoked' && computer.setup?.grant?.state === 'revoked', 'provider_revocation_still_pending_retry_disconnect')
      pass('provider revocation confirmed separately after the local block')
    } else pass('inspection performs no customer mutation', { pendingAction: state.pendingRequest?.action || null })
    await activationSnapshot()
    const final = await inventory(); computer = final.computer
    state.lastObserved = redactedComputer(computer); await persist()
    await screenshot(`hosted-${mode}-desktop`)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload(); await waitReady()
    const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }))
    need(overflow.scroll <= overflow.viewport + 1, 'customer_mobile_overflow')
    await screenshot(`hosted-${mode}-phone`)
    pass('customer view fits the phone viewport', overflow)
    pass('connection secret absent from DOM, browser storage, GET responses, request URLs and browser logs')
    const report = { task: AUTOMATIC_QA.task, mode, hosted: true, base: AUTOMATIC_QA.base,
      completedAt: new Date().toISOString(), userId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId,
      orderId: AUTOMATIC_QA.orderId, enrollmentId: state.enrollmentId, computer: redactedComputer(computer),
      pendingAction: state.pendingRequest?.action || null, connectionFileSaved: Boolean(state.connection),
      checks, browserRuntimeErrors: errors.length, qualification: 'isolated_macos_runtime',
      freshWindowsInstallerTested: false, publicInstallerQualified: false, endpointCommandDispatched: false,
      staffDiagnosticGrantRequested: false, emailsSent: false, browserSessionExported: false }
    await durableWrite(path.join(output, `hosted-${mode}-report.json`), JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify(report))
    return report
  } catch (error) {
    const failure = { task: AUTOMATIC_QA.task, mode: ['prepare', 'inspect', 'verify', 'disconnect'].includes(mode) ? mode : 'invalid', stage,
      code: error instanceof QaFailure ? error.code : 'qualification_failed_raw_error_withheld',
      checks, enrollmentId: state?.enrollmentId || null, pendingAction: state?.pendingRequest?.action || null,
      completedAt: new Date().toISOString(), rawBrowserAndProviderOutputWithheld: true }
    if (page && loggedIn && !page.isClosed()) await bounded(screenshot(`hosted-${failure.mode}-failure`)).catch(() => {})
    if (output && releaseLock) await durableWrite(path.join(output, `hosted-${failure.mode}-failure.json`), JSON.stringify(failure, null, 2) + '\n').catch(() => {})
    console.error(JSON.stringify(failure)); process.exitCode = 1
    return failure
  } finally {
    if (browser) await bounded(browser.close()).catch(() => {})
    if (server) await bounded(server.close()).catch(() => server.kill().catch(() => {}))
    if (releaseLock) await releaseLock()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()
