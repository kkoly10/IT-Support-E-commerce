// Isolated browser qualification. Fake auth, discovery and activation APIs are
// localhost-only. No production request, email, charge or endpoint command.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const base = 'http://127.0.0.1:4187', database = 'http://127.0.0.1:4135'
const output = process.env.ACTIVATION_UI_OUTPUT_DIR || path.join(tmpdir(), 'kocre-activation-ui')
const U = '11111111-1111-4111-8111-111111111111', S = '11111111-1111-4111-8111-111111111112'
const V = '11111111-1111-4111-8111-111111111113', O = '22222222-2222-4222-8222-222222222222'
const goal = 'Keep my company computers reliable and let me follow verified support work in one portal.'
const terms = 'Internal QA offer terms. This simulated service exercises account activation only. No charge or real commercial commitment is created. Remote work requires a separately verified computer and approved scope.'
const scopeText = 'Managed support for one internal QA computer with health diagnostics and separately approved repairs.'
const stamp = () => new Date().toISOString()
let viewerId = U, role = 'client', hasWorkspace = false, signupContext = {}, order = null
let dropOffer = true, dropAccept = true
const receipts = new Map(), deliveries = [], checks = [], pageErrors = [], directWrites = [], layout = []
const org = { id: O, name: 'Synthetic Activation QA', client_status: 'lead', plan: 'pending',
  support_ready: false, payment_status: 'none', agreement_status: 'none', onboarding_status: 'not_started',
  is_internal_test: true, discovery_profile: {} }
const user = () => ({ id: viewerId, aud: 'authenticated', role: 'authenticated', email: 'activation-qa@example.invalid',
  email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'email' },
  user_metadata: { full_name: 'Synthetic Activation QA', signup_context: signupContext }, created_at: '2026-01-01T00:00:00Z' })
function snapshot() {
  return { viewerId, isAdmin: role === 'admin', desiredGoals: org.discovery_profile.desired_goals || '',
    organization: { id: O, name: org.name, clientStatus: org.client_status, plan: org.plan,
      supportReady: org.support_ready, paymentStatus: org.payment_status, agreementStatus: org.agreement_status,
      onboardingStatus: org.onboarding_status, isInternalTest: org.is_internal_test },
    selection: null, requestRevision: 'a'.repeat(64),
    orders: order ? [{ ...order, setup_ready: false, setup_blockers: ['Endpoint enrollment and support validation are still required.'] }] : [],
    signerCandidates: role === 'admin' ? [{ id: U, email: 'activation-qa@example.invalid', full_name: 'Synthetic Activation QA', role: 'client' }] : [],
    canAccept: role === 'client' && viewerId === U && order?.status === 'offered',
    commercialActive: org.client_status === 'active', setupReady: false,
  }
}
const databaseServer = createServer(async (request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*'); response.setHeader('Access-Control-Allow-Headers', '*')
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); response.setHeader('Content-Type', 'application/json')
  if (request.method === 'OPTIONS') { response.end(); return }
  const url = new URL(request.url, database)
  if (url.pathname === '/auth/v1/signup') {
    let text = ''; for await (const chunk of request) text += chunk
    const body = JSON.parse(text); signupContext = body.data.signup_context
    assert.equal(signupContext.desiredGoals, goal)
    response.end(JSON.stringify({ ...user(), email_confirmed_at: null, confirmation_sent_at: stamp() })); return
  }
  if (url.pathname === '/auth/v1/user') { response.end(JSON.stringify(user())); return }
  if (!url.pathname.startsWith('/rest/v1/')) { response.writeHead(404); response.end('{}'); return }
  if (!['GET', 'HEAD'].includes(request.method)) directWrites.push({ method: request.method, table: url.pathname.split('/').pop() })
  const table = url.pathname.split('/').pop(); let rows = []
  if (table === 'profiles' && (hasWorkspace || role === 'admin')) rows = [{ ...user(), full_name: 'Synthetic Activation QA', role,
    organization_id: O, organizations: org, organization: org }]
  if (table === 'organizations') rows = [org]
  const single = request.headers.accept?.includes('vnd.pgrst.object')
  response.setHeader('Content-Range', '0-0/0')
  response.end(JSON.stringify(single ? rows[0] || null : rows))
})
function pass(name, evidence = {}) { checks.push({ name, passed: true, ...evidence }); console.log('PASS: ' + name) }
async function bounded(promise, milliseconds = 8000) {
  let timeout
  try { return await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Bounded operation timed out.')), milliseconds) })]) }
  finally { clearTimeout(timeout) }
}
async function ready(locator) {
  await locator.waitFor()
  for (let count = 0; count < 250; count += 1) {
    if (await locator.isEnabled()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Saved request did not settle into a retryable state.')
}
async function unobscured(locator, label) {
  await locator.scrollIntoViewIfNeeded()
  const observation = await locator.evaluate(element => {
    const box = element.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2
    const hit = document.elementFromPoint(x, y)
    return { visible: Boolean(hit && (hit === element || element.contains(hit))), x, y }
  })
  assert.equal(observation.visible, true, label + ' must not be covered by the navigation.')
  layout.push({ label, ...observation })
}
async function addSession(context) {
  const expires = Math.floor(Date.now() / 1000) + 3600
  const jwt = [Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ sub: viewerId, role: 'authenticated', aud: 'authenticated', exp: expires })).toString('base64url'), 'synthetic-signature'].join('.')
  const session = { access_token: jwt, refresh_token: 'synthetic-refresh', token_type: 'bearer', expires_in: 3600, expires_at: expires, user: user() }
  await context.addCookies([{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain: '127.0.0.1', path: '/', sameSite: 'Lax' }])
}
await mkdir(output, { recursive: true })
await new Promise((resolve, reject) => { databaseServer.once('error', reject); databaseServer.listen(4135, '127.0.0.1', resolve) })
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-H', '127.0.0.1', '-p', '4187'], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
  env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: database, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service', NEXT_TELEMETRY_DISABLED: '1' },
})
let serverLog = '', browser, browserServer, page, context
server.stdout.on('data', chunk => { serverLog = (serverLog + chunk).slice(-6000) })
server.stderr.on('data', chunk => { serverLog = (serverLog + chunk).slice(-6000) })
function stopServer(signal) { try { if (process.platform === 'win32') server.kill(signal); else process.kill(-server.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error } }
try {
  for (let count = 0; count < 120; count += 1) {
    try { if ((await fetch(base + '/signup', { signal: AbortSignal.timeout(1000) })).ok) break } catch {}
    if (count === 119) throw new Error('Isolated Next server failed to start.')
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  browserServer = await chromium.launchServer({ headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
  browser = await chromium.connect(browserServer.wsEndpoint())
  context = await browser.newContext({ viewport: { width: 1360, height: 960 } })
  context.setDefaultTimeout(15000)
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (![base, database].includes(url.origin)) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (url.pathname === '/api/ai/ghost-context') return reply({ context: null })
    if (url.pathname === '/api/signup/complete') {
      const body = request.postDataJSON(); assert.equal(body.desiredGoals, goal)
      assert.equal(body.companyName, 'Synthetic Activation QA')
      org.discovery_profile.desired_goals = body.desiredGoals; hasWorkspace = true
      return reply({ success: true, organizationId: O, next: '/portal/dashboard?welcome=1' })
    }
    if (url.pathname === '/api/client-activation') {
      if (request.method() === 'GET') return reply(snapshot())
      const body = request.postDataJSON(); deliveries.push({ viewerId, body: structuredClone(body) })
      assert.ok(body.requestId, 'New activation writes require a stable request UUID.')
      if (body.action === 'offer' && body.monthlyCents === 0) {
        return reply({ code: 'activation_invalid', error: 'The offer amounts do not match the selected service.' }, 400)
      }
      const key = viewerId + ':' + body.requestId
      if (receipts.has(key)) {
        const prior = receipts.get(key); assert.deepEqual(prior.body, body)
        return reply(prior.result)
      }
      if (body.action === 'offer') {
        assert.equal(role, 'admin'); assert.equal(body.organizationId, O)
        assert.equal(body.service, 'managed'); assert.equal(Number(body.users), 1)
        assert.equal(body.termsText, terms)
        order = { id: randomUUID(), organization_id: O, service_key: body.service, supported_users: Number(body.users),
          authorized_signer_user_id: body.authorizedSignerUserId, monthly_cents: body.monthlyCents, setup_cents: body.setupCents,
          one_time_cents: body.oneTimeCents, scope_summary: body.scopeSummary, exclusions: body.exclusions,
          external_costs: body.externalCosts, support_window: body.supportWindow, activation_mode: 'acceptance',
          terms_text: body.termsText, terms_version: 'offer-terms-v1', terms_hash: createHash('sha256').update(terms).digest('hex'),
          offer_hash: createHash('sha256').update(JSON.stringify(body)).digest('hex'), is_internal_test: true,
          status: 'offered', revision: 0, offered_at: stamp(), quote_valid_until: new Date(Date.now() + 86400000).toISOString(), check_evidence: {} }
      } else if (body.action === 'accept') {
        assert.equal(role, 'client'); assert.equal(viewerId, U); assert.equal(body.orderId, order.id)
        assert.equal(body.acknowledged, true); assert.equal(body.termsHash, order.terms_hash)
        assert.equal(body.termsVersion, order.terms_version); assert.equal(body.offerHash, order.offer_hash)
        Object.assign(order, { status: 'active', accepted_name: body.acceptedName, accepted_by: U, accepted_at: stamp(), activated_at: stamp(), revision: 1 })
        Object.assign(org, { client_status: 'active', plan: 'managed', onboarding_status: 'in_progress' })
      } else throw new Error('Unexpected synthetic activation action: ' + body.action)
      const result = { accepted: true, requestId: body.requestId, order: structuredClone(order) }
      receipts.set(key, { body: structuredClone(body), result })
      if (body.action === 'offer' && dropOffer) { dropOffer = false; return route.abort('failed') }
      if (body.action === 'accept' && dropAccept) { dropAccept = false; return route.abort('failed') }
      return reply(result)
    }
    return reply({ error: 'No synthetic route for ' + url.pathname }, 501)
  })
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(base + '/signup')
  await page.getByLabel('Full name', { exact: true }).fill('Synthetic Activation QA')
  await page.getByLabel('Email', { exact: true }).fill('activation-qa@example.invalid')
  await page.getByLabel('Password', { exact: true }).fill('Synthetic-only-password-123!')
  await page.getByLabel('I am requesting support for a business').check()
  await page.getByLabel('Company name (optional)', { exact: true }).fill('Synthetic Activation QA')
  await page.getByLabel('What would you like to achieve?', { exact: true }).fill(goal)
  await page.getByRole('button', { name: 'Create account', exact: true }).click()
  await page.getByRole('heading', { name: 'Check your email', exact: true }).waitFor()
  assert.equal(hasWorkspace, false)
  pass('signup captures goals with identity metadata before email confirmation')
  await addSession(context)
  await page.goto(base + '/signup?resume=1')
  await page.waitForURL(url => url.pathname === '/portal/dashboard')
  assert.equal(org.discovery_profile.desired_goals, goal)
  pass('confirmed signup resumes the exact goals and provisions the workspace once')

  role = 'admin'; viewerId = S; await context.clearCookies(); await addSession(context)
  await page.goto(base + '/admin/activation?organizationId=' + O)
  await page.getByText(goal, { exact: true }).first().waitFor()
  await page.getByLabel('Service to offer', { exact: true }).selectOption('managed')
  await page.getByLabel('Supported people', { exact: true }).fill('1')
  await page.getByLabel('Authorized client signer', { exact: true }).selectOption(U)
  await page.getByLabel('Included scope', { exact: true }).fill(scopeText)
  await page.getByLabel('Published offer terms', { exact: true }).fill(terms)
  await page.getByLabel('Monthly USD', { exact: true }).fill('0')
  await page.getByRole('button', { name: 'Publish offer in client portal', exact: true }).click()
  await page.getByText('The offer amounts do not match the selected service.', { exact: true }).waitFor()
  await ready(page.getByRole('button', { name: 'Publish offer in client portal', exact: true }))
  assert.equal(await page.getByLabel('Service to offer', { exact: true }).inputValue(), 'managed')
  assert.equal(await page.getByLabel('Supported people', { exact: true }).inputValue(), '1')
  assert.equal(await page.getByLabel('Authorized client signer', { exact: true }).inputValue(), U)
  assert.equal(await page.getByLabel('Included scope', { exact: true }).inputValue(), scopeText)
  assert.equal(await page.getByLabel('Published offer terms', { exact: true }).inputValue(), terms)
  assert.equal(receipts.size, 0)
  await page.getByLabel('Monthly USD', { exact: true }).fill('229')
  pass('a rejected offer keeps the editable draft so staff can correct one field')
  await page.getByRole('button', { name: 'Publish offer in client portal', exact: true }).click()
  await ready(page.getByRole('button', { name: 'Retry saved change', exact: true }))
  assert.equal(receipts.size, 1)
  await page.reload()
  await page.getByRole('button', { name: 'Retry saved change', exact: true }).click()
  await page.getByRole('button', { name: 'Retry saved change', exact: true }).waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Withdraw unaccepted offer', exact: true }).waitFor()
  assert.equal(receipts.size, 1)
  assert.notEqual(deliveries[0].body.requestId, deliveries[1].body.requestId)
  assert.deepEqual(deliveries[1].body, deliveries[2].body)
  pass('staff can quote a goals-first customer and replay an interrupted publication without duplication')
  await page.setViewportSize({ width: 390, height: 844 })
  await unobscured(page.getByRole('heading', { name: 'Client Activation', exact: true }), 'staff heading')
  await unobscured(page.getByLabel('Customer organization', { exact: true }), 'staff organization selector')
  const staffWidth = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }))
  assert.ok(staffWidth.scroll <= staffWidth.viewport + 1)
  await page.screenshot({ path: path.join(output, 'staff-offer-phone.png'), fullPage: true })
  pass('staff offer is usable and unobscured on a phone', staffWidth)

  role = 'client'; viewerId = V; await context.clearCookies(); await addSession(context)
  await page.goto(base + '/portal/activation')
  await page.getByText(/Only the client portal user designated by Kocre/).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Accept terms & activate account', exact: true }).count(), 0)
  pass('another member cannot accept the designated customer offer')
  viewerId = U; await context.clearCookies(); await addSession(context)
  await page.goto(base + '/portal/activation')
  await page.getByText(terms, { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Accept terms & activate account', exact: true }).isDisabled(), true)
  await page.getByLabel('Your full name', { exact: true }).fill('Synthetic Activation QA')
  await page.locator('#offer-acknowledged').check()
  await unobscured(page.getByRole('button', { name: 'Accept terms & activate account', exact: true }), 'customer accept button')
  await page.screenshot({ path: path.join(output, 'customer-offer-phone.png'), fullPage: true })
  pass('customer reviews exact published terms and explicitly acknowledges before acceptance')
  await page.getByRole('button', { name: 'Accept terms & activate account', exact: true }).click()
  await ready(page.getByRole('button', { name: 'Retry saved decision', exact: true }))
  assert.equal(order.status, 'active')
  await page.reload()
  await page.getByRole('button', { name: 'Retry saved decision', exact: true }).waitFor()
  const acceptingPayload = structuredClone(deliveries.at(-1).body)
  viewerId = V; await context.clearCookies(); await addSession(context); await page.reload()
  await page.getByRole('heading', { name: 'Remote support setup pending', exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Retry saved decision', exact: true }).count(), 0)
  viewerId = U; await context.clearCookies(); await addSession(context); await page.reload()
  await page.getByRole('button', { name: 'Retry saved decision', exact: true }).click()
  await page.getByRole('button', { name: 'Retry saved decision', exact: true }).waitFor({ state: 'hidden' })
  await page.getByText('Account active', { exact: true }).first().waitFor()
  assert.equal(receipts.size, 2); assert.deepEqual(deliveries.at(-1).body, acceptingPayload)
  pass('acceptance survives a lost response and reload with exact payload and viewer isolation')
  await page.getByRole('heading', { name: 'Remote support setup pending', exact: true }).waitFor()
  await page.getByText('Internal test — no billing', { exact: true }).first().waitFor()
  assert.equal(org.payment_status, 'none'); assert.equal(org.support_ready, false)
  await page.screenshot({ path: path.join(output, 'customer-active-phone.png'), fullPage: true })
  pass('active account, internal-test billing and pending remote setup remain distinct')
  await page.setViewportSize({ width: 1360, height: 960 }); await page.reload()
  await page.getByText('Account active', { exact: true }).first().waitFor()
  await page.screenshot({ path: path.join(output, 'customer-active-desktop.png'), fullPage: true })
  pass('customer active state remains usable on desktop')
  assert.deepEqual(directWrites, []); assert.deepEqual(pageErrors, [])
  pass('no direct database writes and no browser runtime errors')
  const report = { synthetic: true, productionRequests: false, completedAt: stamp(), checks, layout,
    requestDeliveries: deliveries.length, distinctCommittedWrites: receipts.size, directDatabaseWrites: directWrites.length, pageErrors }
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
} catch (error) {
  if (page && !page.isClosed()) {
    await bounded(page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true })).catch(() => {})
    const visible = await bounded(page.locator('body').innerText()).catch(() => '')
    await writeFile(path.join(output, 'failure.txt'), error.stack + '\n' + visible + '\nSERVER\n' + serverLog)
  }
  throw error
} finally {
  if (browser) await bounded(browser.close()).catch(() => {})
  if (browserServer) await bounded(browserServer.close()).catch(() => browserServer.kill().catch(() => {}))
  stopServer('SIGTERM')
  await bounded(new Promise(resolve => server.exitCode !== null ? resolve() : server.once('close', resolve)), 5000).catch(() => stopServer('SIGKILL'))
  await bounded(new Promise(resolve => databaseServer.close(resolve))).catch(() => databaseServer.closeAllConnections())
}
