// Synthetic browser qualification. All auth, customer data and API responses
// are local fixtures. External browser requests are blocked; no production
// sessions, endpoint commands or hosted mutations are used.
// Run: node scripts/test-computer-enrollment-ui.mjs
// Optional: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, COMPUTER_UI_OUTPUT_DIR.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const base = 'http://127.0.0.1:4186', database = 'http://127.0.0.1:4134'
const output = process.env.COMPUTER_UI_OUTPUT_DIR || path.join(tmpdir(), 'kocre-computer-enrollment-ui-qa')
const U = '11111111-1111-4111-8111-111111111111', V = '11111111-1111-4111-8111-111111111112'
const S = '11111111-1111-4111-8111-111111111113', O = '22222222-2222-4222-8222-222222222222'
const ORDER = '33333333-3333-4333-8333-333333333333', D = '44444444-4444-4444-8444-444444444444'
const E = '55555555-5555-4555-8555-555555555555', P = '66666666-6666-4666-8666-666666666666'
const T = '77777777-7777-4777-8777-777777777777', C = '88888888-8888-4888-8888-888888888888'
let viewerId = U, role = 'client', canRegister = true, connectionError = null, ticket = null
let orders = [{ id: ORDER, serviceKey: 'managed', status: 'accepted' }], computers = []
let dropClientRegister = true, dropAdminRegister = true, dropTicket = true
const deliveries = [], ticketDeliveries = [], directWrites = [], pageErrors = [], blockedOrigins = new Set(), checks = [], layoutEvidence = []
const receipts = new Map(), ticketReceipts = new Map()
const stamp = () => new Date().toISOString()
const user = () => ({ id: viewerId, aud: 'authenticated', role: 'authenticated', email: 'computer-qa@example.invalid', email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'email' }, user_metadata: { full_name: 'Synthetic Computer QA' }, created_at: '2026-01-01T00:00:00Z' })
const organization = { id: O, name: 'Synthetic Computer QA', client_status: 'onboarding', plan: 'managed', support_ready: false }
const provider = { id: P, label: 'Synthetic Windows computer', hostname: 'SYNTHETIC-WINDOWS', platform: 'win32', status: 'online' }
const requested = (id, deviceId, name, platform = 'win32', basis = 'service_order') => ({
  id, deviceId, name, platform, basis, status: 'requested', createdAt: stamp(), verifiedAt: null,
  connection: { state: 'pending', checkedAt: null, lastSeenAt: null },
  support: { state: 'unavailable', runbooks: [], expiresAt: null, internalTest: basis === 'operator' }, canDisconnect: true,
})
const qaComputer = () => ({
  ...requested(E, D, 'QA Support Mac', 'darwin', 'operator'), status: 'verified', verifiedAt: stamp(),
  connection: { state: 'online', checkedAt: stamp(), lastSeenAt: stamp() },
  support: { state: 'available', runbooks: ['health_diagnostics', 'managed_file_restore'], expiresAt: new Date(Date.now() + 86400000).toISOString(), internalTest: true },
})
function snapshot(staff = false) {
  return {
    viewerId, organization: { id: O, name: organization.name }, canRegister,
    registrationReason: canRegister ? null : 'Accept your written service offer before requesting computer setup.',
    orders, computers, setup: { mode: 'assisted', message: 'Kocre will coordinate setup and verify this computer’s connection.' },
    ...(staff ? { organizations: [{ id: O, name: organization.name }], connectedDevices: connectionError ? [] : [provider], legacyDevices: [], ...(connectionError ? { connectionError } : {}) } : {}),
  }
}
function supportSnapshot() {
  return {
    accepted: true, conversation: { id: C, title: ticket?.title || 'Synthetic support', ticketId: T, controlMode: 'ai', revision: 1, updatedAt: stamp() },
    ticket, messages: [], devices: [], availableActions: ['request_human'], nextBefore: null,
    work: { state: 'queued', phase: 'intake', customerSummary: 'Synthetic request saved.' },
  }
}
const dbServer = createServer((request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*')
  response.setHeader('Access-Control-Allow-Headers', '*')
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  response.setHeader('Content-Type', 'application/json')
  if (request.method === 'OPTIONS') { response.end(); return }
  const url = new URL(request.url, database)
  if (url.pathname === '/auth/v1/user') { response.end(JSON.stringify(user())); return }
  if (!url.pathname.startsWith('/rest/v1/')) { response.writeHead(404); response.end('{}'); return }
  const table = url.pathname.split('/').pop()
  if (request.method !== 'GET') directWrites.push({ table, method: request.method })
  let rows = []
  if (table === 'profiles') rows = [{ ...user(), full_name: 'Synthetic Computer QA', role, organization_id: O, organizations: organization, organization }]
  if (table === 'organizations') rows = [organization]
  if (table === 'tickets' && ticket) rows = [{ id: T, ticket_number: 123, organization_id: O, created_by: viewerId, title: ticket.title, description: 'Synthetic general issue', category: 'helpdesk', priority: 'medium', status: 'open', created_at: stamp(), updated_at: stamp(), organizations: organization, organization, creator: { full_name: 'Synthetic Computer QA', email: user().email } }]
  const single = request.headers.accept?.includes('vnd.pgrst.object')
  response.end(JSON.stringify(single ? rows[0] || null : rows))
})

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base, { signal: AbortSignal.timeout(1500) })).ok) return } catch {}
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Local Next server did not start on the isolated UI test port.')
}
function pass(name) { checks.push({ name, passed: true }); console.log('PASS: ' + name) }
async function assertUnobscured(locator, label) {
  await locator.scrollIntoViewIfNeeded()
  let observed
  for (let attempt = 0; attempt < 30; attempt++) {
    observed = await locator.evaluate(element => {
      const rect = element.getBoundingClientRect()
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
      const hit = document.elementFromPoint(x, y)
      return {
        x, y, inViewport: x >= 0 && x < innerWidth && y >= 0 && y < innerHeight,
        unobscured: Boolean(hit && (hit === element || element.contains(hit))),
        target: { tag: element.tagName, id: element.id }, hit: hit ? { tag: hit.tagName, id: hit.id, className: hit.className } : null,
      }
    })
    if (observed.inViewport && observed.unobscured) {
      layoutEvidence.push({ label, ...observed })
      return
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(label + ' is obscured at its center point: ' + JSON.stringify(observed))
}
async function bounded(promise, timeoutMs, label) {
  let timeout
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(label + ' timed out.')), timeoutMs) })])
  } finally { clearTimeout(timeout) }
}
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || (existsSync(macChrome) ? macChrome : existsSync('/usr/lib/chromium/chromium') ? '/usr/bin/chromium' : chromium.executablePath())
if (!existsSync(executablePath)) throw new Error('An installed Chromium executable is required. No download was attempted.')
await mkdir(output, { recursive: true })
await new Promise((resolve, reject) => { dbServer.once('error', reject); dbServer.listen(4134, '127.0.0.1', resolve) })
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-H', '127.0.0.1', '-p', '4186'], {
  cwd: appRoot, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
  env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: database, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service', OPENAI_API_KEY: 'synthetic-unused', KOCRE_PC_ORIGIN: 'https://synthetic-endpoint.invalid', KOCRE_PC_SERVICE_TOKEN: 'synthetic-unused', NEXT_TELEMETRY_DISABLED: '1' },
})
let serverLog = '', browser, browserServer, page, serverClosed = false
server.once('close', () => { serverClosed = true })
server.stdout.on('data', chunk => { serverLog = (serverLog + chunk).slice(-5000) })
server.stderr.on('data', chunk => { serverLog = (serverLog + chunk).slice(-5000) })
async function capturePageState(name) {
  if (!page || page.isClosed()) return null
  const state = await bounded(page.evaluate(() => ({
    url: location.href, title: document.title, text: document.body.innerText.slice(0, 50000),
    headings: Array.from(document.querySelectorAll('h1,h2,h3,h4')).map(element => element.textContent.trim()),
    labels: Array.from(document.querySelectorAll('label')).map(element => ({ text: element.textContent.trim(), htmlFor: element.htmlFor, controlId: element.control?.id || null })),
    controls: Array.from(document.querySelectorAll('input,select,textarea')).map(element => ({
      tag: element.tagName, id: element.id, type: element.type, name: element.name, disabled: element.disabled,
      value: element.value, ariaLabel: element.getAttribute('aria-label'), ariaLabelledBy: element.getAttribute('aria-labelledby'),
      labels: Array.from(element.labels || []).map(label => label.textContent.trim()),
      ...(element.tagName === 'SELECT' ? { options: Array.from(element.options).map(option => ({ value: option.value, text: option.textContent })) } : {}),
    })),
    navigation: ['#admin-navigation', '.admin-mobile-header', '.admin-sidebar-overlay', '.admin-main'].map(selector => {
      const element = document.querySelector(selector)
      if (!element) return { selector, present: false }
      const rect = element.getBoundingClientRect(), style = getComputedStyle(element)
      return { selector, present: true, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, visibility: style.visibility, display: style.display, transform: style.transform, pointerEvents: style.pointerEvents, ariaHidden: element.getAttribute('aria-hidden'), inert: element.inert }
    }),
  })), 5000, 'Capture synthetic page state')
  await writeFile(path.join(output, name + '-dom.json'), JSON.stringify(state, null, 2) + '\n')
  try {
    const accessibility = await bounded(page.locator('body').ariaSnapshot(), 5000, 'Capture accessibility tree')
    await writeFile(path.join(output, name + '-accessibility.txt'), accessibility + '\n')
  } catch (error) { state.accessibilityCaptureError = error.message }
  try { await bounded(page.screenshot({ path: path.join(output, name + '.png'), fullPage: true }), 5000, 'Capture synthetic screenshot') }
  catch (error) { state.screenshotCaptureError = error.message }
  return state
}
function signalOwnedServer(signal) {
  if (!server.pid) return
  try {
    // POSIX group was created by this test; includes only this Next process
    // and its own workers. Never match or terminate unrelated processes.
    if (process.platform !== 'win32') process.kill(-server.pid, signal)
    else server.kill(signal)
  } catch (error) { if (error.code !== 'ESRCH') console.error('Owned Next shutdown:', error.message) }
}
try {
  await waitForServer()
  browserServer = await chromium.launchServer({ executablePath, headless: true, args: ['--no-sandbox'] })
  browser = await chromium.connect(browserServer.wsEndpoint())
  const context = await browser.newContext({ viewport: { width: 1360, height: 950 } })
  context.setDefaultTimeout(15000)
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  const jwt = [Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'), Buffer.from(JSON.stringify({ sub: U, role: 'authenticated', aud: 'authenticated', exp: expiresAt })).toString('base64url'), 'synthetic-signature'].join('.')
  const session = { access_token: jwt, refresh_token: 'synthetic-refresh', token_type: 'bearer', expires_in: 3600, expires_at: expiresAt, user: user() }
  await context.addCookies([{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain: '127.0.0.1', path: '/', sameSite: 'Lax' }])
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (![base, database].includes(url.origin)) { blockedOrigins.add(url.origin); return route.abort() }
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (url.pathname === '/api/ai/ghost-context') return reply({ context: null })
    if (['/api/computers', '/api/computers/admin'].includes(url.pathname)) {
      const staff = url.pathname.endsWith('/admin')
      if (route.request().method() === 'GET') return reply(snapshot(staff))
      const body = route.request().postDataJSON()
      deliveries.push({ staff, body })
      if (body.action === 'register') {
        assert.ok(body.requestId, 'Every registration carries a stable request identifier.')
        const key = `${viewerId}:${staff}:${body.requestId}`
        if (receipts.has(key)) {
          const saved = receipts.get(key)
          assert.deepEqual(body, saved.body, 'A registration retry changed its original payload.')
          return reply(saved.result)
        }
        if (staff) assert.equal(body.organizationId, O)
        else assert.equal(body.serviceOrderId, ORDER)
        const computer = requested(randomUUID(), randomUUID(), body.name, body.platform, staff ? body.basis : 'service_order')
        computers.push(computer)
        const result = { success: true, computer }
        receipts.set(key, { body: structuredClone(body), result: structuredClone(result) })
        if (!staff && dropClientRegister) { dropClientRegister = false; return route.abort('failed') }
        if (staff && dropAdminRegister) { dropAdminRegister = false; return route.abort('failed') }
        return reply(result)
      }
      assert.equal(Object.hasOwn(body, 'organizationId'), false, 'Verify/disconnect use the exact enrollment identifier, without unsupported fields.')
      const computer = computers.find(entry => entry.id === body.enrollmentId)
      assert.ok(computer, 'Mutation targets an existing exact enrollment.')
      if (body.action === 'verify') {
        assert.ok(staff); assert.equal(body.pcDeviceId, P); assert.equal(computer.platform, 'win32')
        computer.status = 'verified'; computer.verifiedAt = stamp()
        computer.connection = { state: 'online', checkedAt: stamp(), lastSeenAt: stamp() }
      } else if (body.action === 'disconnect') {
        computer.status = 'revoked'; computer.canDisconnect = false
        computer.support = { ...computer.support, state: 'unavailable', runbooks: [] }
      } else throw new Error('Unexpected synthetic computer action.')
      return reply({ success: true, computer })
    }
    if (url.pathname === '/api/support/tickets' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      ticketDeliveries.push(body)
      if (ticketReceipts.has(body.requestId)) {
        const saved = ticketReceipts.get(body.requestId)
        assert.deepEqual(body, saved.body, 'The saved ticket retry changed its original target or payload.')
        return reply(saved.result)
      }
      ticket = { id: T, ticketNumber: 123, title: body.title, status: 'open', priority: body.priority }
      const result = supportSnapshot()
      ticketReceipts.set(body.requestId, { body: structuredClone(body), result })
      if (dropTicket) { dropTicket = false; return route.abort('failed') }
      return reply(result)
    }
    if (url.pathname.startsWith('/api/support/') && route.request().method() === 'GET') {
      if (url.pathname === '/api/support/conversations') return reply({ conversations: ticket ? [supportSnapshot().conversation] : [] })
      return reply(supportSnapshot())
    }
    return reply({ error: 'No synthetic handler for this API.' }, 501)
  })
  page = await context.newPage()
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(base + '/portal/computers')
  await page.getByRole('textbox', { name: 'Computer name', exact: true }).fill('QA Setup laptop')
  await page.getByRole('button', { name: 'Request computer setup', exact: true }).click()
  await page.getByRole('button', { name: 'Retry same request', exact: true }).waitFor()
  const originalRegistration = structuredClone(deliveries[0].body)
  assert.equal(computers.length, 1)
  await page.reload()
  await page.getByRole('button', { name: 'Retry same request', exact: true }).waitFor()
  assert.equal(await page.getByRole('textbox', { name: 'Computer name', exact: true }).inputValue(), 'QA Setup laptop')
  assert.ok(await page.getByRole('textbox', { name: 'Computer name', exact: true }).isDisabled())
  pass('customer uncertain registration survives reload with the original locked form')

  viewerId = V
  await page.reload()
  await page.getByRole('textbox', { name: 'Computer name', exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Retry same request', exact: true }).count(), 0)
  assert.equal(await page.getByRole('textbox', { name: 'Computer name', exact: true }).inputValue(), '')
  assert.equal(deliveries.length, 1)
  viewerId = U
  await page.reload()
  await page.getByRole('button', { name: 'Retry same request', exact: true }).click()
  await page.getByText(/Setup requested\. Kocre will coordinate installation/).waitFor()
  assert.equal(deliveries.length, 2); assert.deepEqual(deliveries[1].body, originalRegistration); assert.equal(computers.length, 1)
  assert.equal(await page.evaluate(() => sessionStorage.getItem(`kocre:computer-request:v1:client:${'11111111-1111-4111-8111-111111111111'}:${'22222222-2222-4222-8222-222222222222'}`)), null)
  pass('saved enrollment stays private to its viewer and replays exactly once')
  await page.screenshot({ path: path.join(output, 'customer-requested-desktop.png'), fullPage: true })

  canRegister = false; orders = []; organization.client_status = 'lead'; computers = []
  await page.reload()
  await page.getByText('Accept your written service offer before requesting computer setup.', { exact: true }).waitFor()
  assert.equal(await page.getByRole('textbox', { name: 'Computer name', exact: true }).count(), 0)
  assert.ok(await page.getByRole('link', { name: /Review offer & activation/ }).isVisible())
  assert.ok(await page.getByRole('heading', { name: 'Your computers will appear here', exact: true }).isVisible())
  pass('lead sees an honest empty state and accepted-offer gate')

  computers = [qaComputer()]
  await page.reload()
  await page.getByRole('heading', { name: 'QA Support Mac', exact: true }).waitFor()
  await page.getByText('Connected', { exact: true }).waitFor()
  assert.ok(await page.getByText(/macOS · Internal test/).isVisible())
  const supportHref = await page.getByRole('link', { name: 'Request support →', exact: true }).getAttribute('href')
  assert.equal(supportHref, '/portal/tickets/new?deviceId=' + D)
  await page.getByRole('link', { name: 'Request support →', exact: true }).click()
  await page.getByRole('option', { name: 'QA Support Mac', exact: true }).waitFor({ state: 'attached' })
  assert.equal(await page.getByLabel('Computer (optional)', { exact: true }).inputValue(), D)
  pass('verified internal QA computer links to the exact selected support target')

  computers[0].connection.state = 'offline'; computers[0].support.state = 'unavailable'
  await page.goto(base + '/portal/computers')
  await page.getByText('Offline', { exact: true }).waitFor()
  assert.ok(await page.getByText('Approved tasks await a confirmed connection', { exact: true }).isVisible())
  assert.ok(await page.getByRole('link', { name: 'Request support →', exact: true }).isVisible())
  await page.getByRole('button', { name: 'Disconnect computer', exact: true }).click()
  await page.getByText(/This blocks future Kocre work\. An action that has already started may still finish\./).waitFor()
  await page.getByRole('button', { name: 'Confirm disconnect', exact: true }).click()
  await page.getByText('Disconnected', { exact: true }).waitFor()
  assert.equal(computers[0].status, 'revoked')
  assert.equal(deliveries.at(-1).body.enrollmentId, E)
  pass('offline status is separate from support scope and disconnect states its in-flight limit')

  computers = [qaComputer()]
  await page.reload()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('heading', { name: 'QA Support Mac', exact: true }).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Customer phone page overflows horizontally.')
  await page.screenshot({ path: path.join(output, 'customer-computers-phone.png'), fullPage: true })
  pass('customer computer inventory fits a 390px phone viewport')

  await page.setViewportSize({ width: 1360, height: 950 })
  role = 'admin'; viewerId = S; canRegister = true; orders = [{ id: ORDER, serviceKey: 'managed', status: 'accepted' }]
  computers = [requested(E, D, 'QA Windows setup')]
  await page.goto(base + '/admin/computers?organizationId=' + O)
  await page.getByRole('heading', { name: 'QA Windows setup', exact: true }).waitFor()
  const staffSelectState = await capturePageState('staff-before-verification')
  console.log('STAFF_SELECT_OBSERVED ' + JSON.stringify(staffSelectState.controls.filter(control => control.tag === 'SELECT')))
  await page.getByLabel('Connected Windows computer', { exact: true }).selectOption(P)
  await page.getByRole('checkbox', { name: /I checked that the selected computer/ }).check()
  await page.getByRole('button', { name: 'Verify this computer', exact: true }).click()
  await page.getByText('Computer identity and connection verified. Approved support scope is shown separately below.', { exact: true }).waitFor()
  assert.equal(computers[0].status, 'verified')
  assert.deepEqual(deliveries.at(-1).body, { action: 'verify', enrollmentId: E, pcDeviceId: P })
  pass('staff verifies an exact platform-matched endpoint without granting support authority')

  await page.getByRole('textbox', { name: 'Computer name', exact: true }).fill('QA Operator laptop')
  await page.getByLabel('Enrollment basis', { exact: true }).selectOption('operator')
  await page.getByLabel('Internal test evidence', { exact: true }).fill('Synthetic owner-approved enrollment test for this exact QA computer.')
  await page.getByRole('button', { name: 'Register setup request', exact: true }).click()
  await page.getByRole('button', { name: 'Retry same request', exact: true }).waitFor()
  const originalAdminRegistration = structuredClone(deliveries.at(-1).body)
  await page.reload()
  await page.getByRole('button', { name: 'Retry same request', exact: true }).waitFor()
  assert.ok(await page.getByLabel('Customer organization', { exact: true }).isDisabled())
  assert.equal(await page.getByLabel('Internal test evidence', { exact: true }).inputValue(), originalAdminRegistration.scopeEvidence)
  assert.ok(await page.getByLabel('Internal test evidence', { exact: true }).isDisabled())
  await page.getByRole('button', { name: 'Retry same request', exact: true }).click()
  await page.getByText('Setup request saved. Verify the exact connected computer when assisted setup is complete.', { exact: true }).waitFor()
  assert.deepEqual(deliveries.at(-1).body, originalAdminRegistration)
  assert.equal(computers.filter(computer => computer.name === 'QA Operator laptop').length, 1)
  pass('staff registration preserves exact scope evidence and identifier across an interrupted response and reload')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  const adminHeading = page.getByRole('heading', { name: 'Computer enrollment', exact: true })
  const organizationSelect = page.getByLabel('Customer organization', { exact: true })
  const navigation = page.locator('#admin-navigation')
  const openNavigation = page.getByRole('button', { name: 'Open admin navigation', exact: true })
  await adminHeading.waitFor()
  await navigation.waitFor({ state: 'hidden' })
  assert.equal(await openNavigation.getAttribute('aria-expanded'), 'false')
  await assertUnobscured(adminHeading, 'staff phone heading with navigation closed')
  await assertUnobscured(organizationSelect, 'staff phone organization selector with navigation closed')

  await openNavigation.click()
  await navigation.waitFor({ state: 'visible' })
  const computersNavigation = navigation.getByRole('link', { name: 'Computers', exact: true })
  assert.equal(await computersNavigation.getAttribute('href'), '/admin/computers')
  await assertUnobscured(computersNavigation, 'staff phone Computers navigation link with menu open')
  await page.keyboard.press('Escape')
  await navigation.waitFor({ state: 'hidden' })
  assert.equal(await openNavigation.getAttribute('aria-expanded'), 'false')
  assert.ok(await openNavigation.evaluate(element => document.activeElement === element), 'Escape did not restore focus to the navigation toggle.')

  await openNavigation.click()
  await page.getByRole('button', { name: 'Close admin navigation', exact: true }).click()
  await navigation.waitFor({ state: 'hidden' })
  await openNavigation.click()
  await page.getByRole('button', { name: 'Close admin navigation backdrop', exact: true }).click({ position: { x: 380, y: 120 } })
  await navigation.waitFor({ state: 'hidden' })

  await openNavigation.click()
  await computersNavigation.click()
  await page.waitForURL(base + '/admin/computers')
  await adminHeading.waitFor()
  await navigation.waitFor({ state: 'hidden' })
  assert.equal(await openNavigation.getAttribute('aria-expanded'), 'false')
  await assertUnobscured(adminHeading, 'staff phone heading after navigation')
  await assertUnobscured(organizationSelect, 'staff phone organization selector after navigation')
  pass('staff phone navigation starts closed, opens usable links, and closes on Escape, close button, backdrop and navigation')

  await page.setViewportSize({ width: 1360, height: 950 })
  await page.waitForFunction(() => document.getElementById('admin-navigation')?.getAttribute('aria-hidden') !== 'true')
  await navigation.waitFor({ state: 'visible' })
  assert.equal(await openNavigation.isVisible(), false)
  await assertUnobscured(adminHeading, 'staff desktop heading beside permanent navigation')
  await assertUnobscured(organizationSelect, 'staff desktop organization selector beside permanent navigation')
  pass('desktop retains visible navigation without covering the main content')

  await page.setViewportSize({ width: 390, height: 844 })
  await navigation.waitFor({ state: 'hidden' })
  await assertUnobscured(adminHeading, 'final staff phone heading')
  await assertUnobscured(organizationSelect, 'final staff phone organization selector')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Staff phone page overflows horizontally.')
  await page.screenshot({ path: path.join(output, 'staff-computers-phone.png'), fullPage: true })
  pass('staff enrollment fits a 390px phone viewport with unobscured heading and form')

  role = 'client'; viewerId = U; computers = [qaComputer()]
  await page.setViewportSize({ width: 1360, height: 950 })
  await page.goto(base + '/portal/tickets/new')
  await page.getByRole('option', { name: 'QA Support Mac', exact: true }).waitFor({ state: 'attached' })
  await page.getByLabel('Computer (optional)', { exact: true }).selectOption('')
  await page.getByLabel('Title *', { exact: true }).fill('Synthetic general support issue')
  await page.getByLabel('Description *', { exact: true }).fill('This is a general support question and must not gain a device target on retry.')
  await page.getByLabel('Category *', { exact: true }).selectOption('helpdesk')
  await page.getByRole('button', { name: 'Submit Support Request', exact: true }).click()
  await page.getByRole('button', { name: 'Retry saved request safely', exact: true }).waitFor()
  assert.equal(ticketDeliveries[0].deviceId, null)
  await page.goto(base + '/portal/tickets/new?deviceId=' + D)
  await page.getByRole('button', { name: 'Retry saved request safely', exact: true }).waitFor()
  assert.equal(await page.getByLabel('Computer (optional)', { exact: true }).inputValue(), '')
  assert.ok(await page.getByLabel('Computer (optional)', { exact: true }).isDisabled())
  await page.getByRole('button', { name: 'Retry saved request safely', exact: true }).click()
  await page.waitForURL('**/portal/tickets/' + T)
  assert.equal(ticketDeliveries.length, 2)
  assert.equal(ticketDeliveries[1].deviceId, null)
  assert.deepEqual(ticketDeliveries[1], ticketDeliveries[0])
  pass('uncertain general ticket keeps its original null target despite a later device URL')

  assert.deepEqual(directWrites, [], 'UI bypassed the application APIs and wrote directly to database fixtures.')
  assert.deepEqual(pageErrors, [], 'Browser runtime errors occurred.')
  pass('no direct database writes or browser runtime errors')
  const report = { synthetic: true, productionRequests: false, completedAt: stamp(), checks, layoutEvidence, registrationWrites: receipts.size, ticketWrites: ticketReceipts.size, directDatabaseWrites: directWrites.length, pageErrors, blockedExternalOrigins: [...blockedOrigins], screenshots: output }
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
} catch (error) {
  console.error(error.stack)
  console.error('Local server log:', serverLog)
  let failureState
  try { failureState = await capturePageState('failure') } catch (captureError) { failureState = { captureError: captureError.message, url: page?.url() || null } }
  await writeFile(path.join(output, 'failure.json'), JSON.stringify({ synthetic: true, completedAt: stamp(), error: error.message, checks, pageErrors, pageState: failureState }, null, 2) + '\n')
  process.exitCode = 1
} finally {
  if (browser) {
    try { await bounded(browser.close(), 5000, 'Close owned test browser') }
    catch (error) { console.error(error.message) }
  }
  if (browserServer) {
    try { await bounded(browserServer.close(), 3000, 'Close owned browser server') }
    catch {
      try { await bounded(browserServer.kill(), 3000, 'Terminate owned test browser') }
      catch { try { process.kill(browserServer.process().pid, 'SIGKILL') } catch {} }
    }
  }
  signalOwnedServer('SIGTERM')
  if (!serverClosed) {
    try { await bounded(new Promise(resolve => server.once('close', resolve)), 5000, 'Stop owned Next server') }
    catch { signalOwnedServer('SIGKILL') }
  }
  server.stdout.destroy(); server.stderr.destroy(); server.unref()
  dbServer.closeAllConnections()
  try { await bounded(new Promise(resolve => dbServer.close(resolve)), 3000, 'Close local fixture database') }
  catch { dbServer.unref() }
}
