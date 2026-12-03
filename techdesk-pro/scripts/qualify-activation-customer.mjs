// Real hosted browser qualification for ONE authorized internal QA customer.
// Uses the normal login and customer pages, with a private generated password.
// No owner session, server credential, admin impersonation or browser profile
// export is used. Run signup first, then mark the exact workspace as internal
// QA through an authorized operator path and publish its offer in the admin UI.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

const mode = process.argv[2]
assert.ok(['signup', 'accept', 'inspect'].includes(mode), 'Choose signup, accept or inspect.')
const base = 'https://kocreit.com'
const task = 'kocre-customer-activation-20261203'
const output = process.env.KOCRE_ACTIVATION_QA_DIR
assert.ok(output && path.isAbsolute(output), 'A private absolute QA directory is required.')
const fixturePath = path.join(output, 'private-fixture.json')
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'))
assert.equal(fixture.task, task)
assert.equal(fixture.email, 'activation-qa-20261203@kocre.test')
assert.equal(fixture.project, 'ibmdgjfhuxlxmyejqqdx')
const goals = 'Internal QA: I want managed IT support for one computer, clear support progress in the portal, and an AI technician that can diagnose and verify approved repairs. This is a simulated customer; no billable service or payment is authorized.'
const checks = [], errors = [], deliveries = []
let browserServer, browser, page
function pass(name, evidence = {}) { checks.push({ name, passed: true, ...evidence }); console.log('PASS: ' + name) }
async function bounded(promise, milliseconds = 8000) {
  let timeout
  try { return await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Bounded browser operation timed out.')), milliseconds) })]) }
  finally { clearTimeout(timeout) }
}
async function ready(locator) {
  await locator.waitFor({ timeout: 25000 })
  for (let count = 0; count < 250; count += 1) {
    if (await locator.isEnabled()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Saved request did not settle into a retryable state.')
}
function internalTest(state) { return Boolean(state?.organization?.isInternalTest ?? state?.organization?.is_internal_test) }
async function snapshot() {
  const response = await page.request.get(base + '/api/client-activation')
  assert.equal(response.status(), 200)
  const state = await response.json()
  assert.equal(state.viewerId, fixture.userId, 'The ordinary customer session must match the exact QA identity.')
  if (fixture.organizationId) assert.equal(state.organization.id, fixture.organizationId)
  return state
}
async function login(next) {
  await page.goto(base + '/login?' + new URLSearchParams({ next }))
  await page.getByLabel('Email', { exact: true }).fill(fixture.email)
  await page.getByLabel('Password', { exact: true }).fill(fixture.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.waitForURL(url => url.pathname !== '/login', { timeout: 25000 })
  pass('normal password login succeeds for the exact internal QA customer')
}
await mkdir(output, { recursive: true, mode: 0o700 })
try {
  browserServer = await chromium.launchServer({ headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'],
  })
  browser = await chromium.connect(browserServer.wsEndpoint())
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } })
  page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  if (mode === 'signup') {
    assert.ok(!fixture.organizationId, 'Signup already completed; use inspect instead of creating another workspace.')
    await login('/signup')
    await page.waitForURL(url => url.pathname === '/signup')
    await page.getByLabel('Full name', { exact: true }).fill('Kocre Activation QA')
    await page.getByLabel('I am requesting support for a business').check()
    await page.getByLabel('Company name (optional)', { exact: true }).fill('Kocre Activation QA — internal test')
    await page.getByLabel('What would you like to achieve?', { exact: true }).fill(goals)
    await page.screenshot({ path: path.join(output, 'customer-goals-before-submit.png'), fullPage: true })
    const responsePromise = page.waitForResponse(response => new URL(response.url()).pathname === '/api/signup/complete' && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Continue to portal', exact: true }).click()
    const response = await responsePromise
    assert.equal(response.status(), 200)
    const completed = await response.json()
    fixture.organizationId = completed.organizationId
    fixture.signupCompletedAt = new Date().toISOString()
    await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 })
    await page.waitForURL(url => url.pathname === '/portal/dashboard')
    const state = await snapshot()
    assert.equal(state.desiredGoals, goals)
    assert.equal(state.organization.clientStatus, 'lead')
    assert.equal(internalTest(state), false, 'Public signup must not self-assign test privileges.')
    assert.equal(state.orders.length, 0)
    pass('hosted signup saves goals and creates one lead workspace without activating service', { organizationId: fixture.organizationId })
    await page.screenshot({ path: path.join(output, 'customer-goals-saved.png'), fullPage: true })
  } else {
    assert.ok(fixture.organizationId)
    await login('/portal/activation')
    await page.goto(base + '/portal/activation')
    let state = await snapshot()
    assert.equal(internalTest(state), true, 'Only an operator-marked internal QA workspace may be exercised by this script.')
    if (mode === 'accept') {
      const order = state.orders.find(item => item.status === 'offered')
      assert.ok(order, 'An exact published QA offer is required; inspect if already accepted.')
      assert.equal(order.authorized_signer_user_id, fixture.userId)
      assert.equal(order.activation_mode, 'acceptance')
      assert.equal(order.is_internal_test, true)
      assert.ok(order.terms_hash && order.terms_version && order.terms_text)
      fixture.orderId = order.id
      await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 })
      const foreign = await page.request.get(base + '/api/client-activation?organizationId=fae678eb-7ba1-4fd1-b8a0-bcb60df23c5c')
      assert.equal(foreign.status(), 403)
      const conflictStarted = Date.now()
      const changedTerms = await page.request.post(base + '/api/client-activation', { timeout: 10000, headers: { origin: base }, data: {
        action: 'accept', orderId: order.id, expectedRevision: order.revision, requestId: randomUUID(),
        acceptedName: 'Kocre Activation QA', acknowledged: true, termsVersion: order.terms_version, termsHash: '0'.repeat(64), offerHash: order.offer_hash,
      } })
      assert.equal(changedTerms.status(), 409, 'Changed terms must be a terminal conflict, not a transient database retry.')
      assert.equal((await changedTerms.json()).code, 'activation_terms_changed')
      const termsConflictMs = Date.now() - conflictStarted
      const revisionStarted = Date.now()
      const staleRevision = await page.request.post(base + '/api/client-activation', { timeout: 10000, headers: { origin: base }, data: {
        action: 'accept', orderId: order.id, expectedRevision: order.revision + 1, requestId: randomUUID(),
        acceptedName: 'Kocre Activation QA', acknowledged: true, termsVersion: order.terms_version,
        termsHash: order.terms_hash, offerHash: order.offer_hash,
      } })
      assert.equal(staleRevision.status(), 409)
      assert.equal((await staleRevision.json()).code, 'activation_revision_conflict')
      const revisionConflictMs = Date.now() - revisionStarted
      assert.equal((await snapshot()).orders.find(item => item.id === order.id).status, 'offered')
      pass('hosted customer cannot read another organization; wrong terms and stale revisions fail promptly without acceptance', { termsConflictMs, revisionConflictMs })

      let dropped = false
      await page.route('**/api/client-activation', async route => {
        const request = route.request()
        if (request.method() !== 'POST') return route.continue()
        const payload = request.postDataJSON()
        if (payload.action !== 'accept') return route.continue()
        deliveries.push(payload)
        fixture.lastAcceptanceRequest = payload
        await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 })
        if (!dropped) {
          const response = await route.fetch()
          assert.equal(response.status(), 200)
          dropped = true
          return route.abort('failed')
        }
        return route.continue()
      })
      await page.getByLabel('Your full name', { exact: true }).fill('Kocre Activation QA')
      await page.locator('#offer-acknowledged').check()
      await page.screenshot({ path: path.join(output, 'customer-offer-reviewed.png'), fullPage: true })
      await page.getByRole('button', { name: 'Accept terms & activate account', exact: true }).click()
      await ready(page.getByRole('button', { name: 'Retry saved decision', exact: true }))
      assert.equal(dropped, true, 'The server must have completed the accepted request before the browser reloads.')
      await page.reload()
      const retry = page.getByRole('button', { name: 'Retry saved decision', exact: true })
      await retry.waitFor()
      const replayResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-activation' && response.request().method() === 'POST')
      await retry.click()
      assert.equal((await replayResponse).status(), 200)
      await retry.waitFor({ state: 'hidden' })
      assert.equal(deliveries.length, 2)
      assert.deepEqual(deliveries[1], deliveries[0])
      state = await snapshot()
      const activated = state.orders.find(item => item.id === order.id)
      assert.equal(activated.status, 'active')
      assert.equal(activated.accepted_by, fixture.userId)
      assert.equal(activated.terms_hash, order.terms_hash)
      assert.equal(activated.terms_version, order.terms_version)
      assert.equal(state.organization.clientStatus, 'active')
      assert.equal(state.organization.supportReady, false)
      assert.equal(activated.setup_ready, false)
      assert.ok(!activated.payment_verified_at && !activated.agreement_verified_at)
      fixture.acceptanceRequestId = deliveries[0].requestId
      fixture.acceptedAt = activated.accepted_at
      await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 })
      pass('real terms acceptance activates the account and safely replays the lost response after reload', { orderId: order.id, requestId: fixture.acceptanceRequestId })
      pass('activation leaves unverified payment and remote-support setup evidence unchanged')
    }
    await page.getByText('Account active', { exact: true }).first().waitFor()
    await page.screenshot({ path: path.join(output, 'customer-account-active.png'), fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await page.getByText('Account active', { exact: true }).first().waitFor()
    const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }))
    assert.ok(overflow.scroll <= overflow.viewport + 1)
    await page.screenshot({ path: path.join(output, 'customer-account-active-phone.png'), fullPage: true })
    pass('hosted customer activation status fits the phone viewport', overflow)
    const computers = await page.request.get(base + '/api/computers')
    assert.equal(computers.status(), 200)
    const inventory = await computers.json()
    assert.equal(inventory.organization.id, fixture.organizationId)
    assert.equal(inventory.canRegister, true)
    pass('accepted account can request computer setup for its own organization')
  }
  assert.deepEqual(errors, [])
  pass('no customer browser runtime errors')
  const report = { task, mode, hosted: true, base, syntheticIdentity: true, emailsSent: false,
    confirmedEmailByAdminForTest: true, userId: fixture.userId, organizationId: fixture.organizationId,
    orderId: fixture.orderId || null, completedAt: new Date().toISOString(), checks,
    acceptanceDeliveries: deliveries.map(item => ({ action: item.action, requestId: item.requestId, orderId: item.orderId, termsHash: item.termsHash })),
    normalSignupEmailDeliveryTested: false, endpointCommandDispatched: false }
  await writeFile(path.join(output, 'hosted-' + mode + '-report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
} catch (error) {
  if (page && !page.isClosed()) await bounded(page.screenshot({ path: path.join(output, 'hosted-' + mode + '-failure.png'), fullPage: true })).catch(() => {})
  await writeFile(path.join(output, 'hosted-' + mode + '-failure.json'), JSON.stringify({ task, mode, message: error.message, checks, errors }, null, 2) + '\n')
  throw error
} finally {
  if (browser) await bounded(browser.close()).catch(() => {})
  if (browserServer) await bounded(browserServer.close()).catch(() => browserServer.kill().catch(() => {}))
}
