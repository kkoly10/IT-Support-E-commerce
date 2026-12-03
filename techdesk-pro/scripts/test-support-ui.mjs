// Synthetic browser qualification only. Starts local fixture auth/database and
// Next dev servers, intercepts every application API, and blocks external URLs.
// No real sessions, customer records, provider calls, or production writes.
// Run: node scripts/test-support-ui.mjs
// Requires an installed Playwright Chromium; optionally set
// PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to an existing browser executable.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const base = 'http://127.0.0.1:4175', database = 'http://127.0.0.1:4123'
const output = path.join(tmpdir(), 'kocre-support-ui-qa')
const U = '11111111-1111-4111-8111-111111111111', O = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333', T = '44444444-4444-4444-8444-444444444444'
const D = '55555555-5555-4555-8555-555555555555'
let role = 'client', failSnapshots = false, dropNextMessage = true, conversation = null, ticket = null
let work = { state: 'queued', phase: 'intake', customerSummary: 'Your message is saved and waiting to be processed.' }
const messages = [], deliveries = [], actions = [], directWrites = [], pageErrors = [], receipts = new Map()
const user = { id: U, aud: 'authenticated', role: 'authenticated', email: 'qa@example.invalid', email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'email' }, user_metadata: { full_name: 'QA Client' }, created_at: '2026-01-01T00:00:00Z' }
const organization = { id: O, name: 'QA Example Organization', client_status: 'active', plan: 'managed', support_ready: true, onboarding_status: 'completed', agreement_status: 'signed', payment_status: 'active' }
const rawTicket = () => ticket ? { id: T, ticket_number: 123, organization_id: O, created_by: U, assigned_to: ticket.assignedTo, title: ticket.title, description: 'Synthetic Outlook issue for interface testing.', status: ticket.status, priority: ticket.priority || 'medium', category: 'helpdesk', created_at: '2026-12-02T12:00:00Z', updated_at: new Date().toISOString(), organization, creator: { full_name: 'QA Client', email: user.email } } : null
const rawMessages = () => messages.map(message => ({ id: message.id, ticket_id: T, conversation_id: C, body: message.body, sender_id: U, sender_type: message.senderType, is_internal_note: message.isInternalNote, ai_generated: message.senderType === 'ai', created_at: message.createdAt, sender: { full_name: message.senderType === 'client' ? 'QA Client' : 'QA Operator', role }, profiles: { full_name: 'QA Client' } }))
const dbServer = createServer((request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*')
  response.setHeader('Access-Control-Allow-Headers', '*')
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  response.setHeader('Content-Type', 'application/json')
  if (request.method === 'OPTIONS') { response.end(); return }
  const url = new URL(request.url, database)
  if (url.pathname === '/auth/v1/user') { response.end(JSON.stringify(user)); return }
  if (!url.pathname.startsWith('/rest/v1/')) { response.writeHead(404); response.end('{}'); return }
  const table = url.pathname.split('/').pop()
  if (request.method !== 'GET' && ['tickets', 'ticket_messages'].includes(table)) directWrites.push({ table, method: request.method })
  let rows = []
  if (table === 'profiles') rows = [{ ...user, role, organization_id: O, full_name: 'QA Client', organizations: organization, organization }]
  if (table === 'organizations') rows = [organization]
  if (table === 'tickets' && ticket) rows = [rawTicket()]
  if (table === 'ticket_messages') rows = rawMessages()
  const single = request.headers.accept?.includes('vnd.pgrst.object')
  response.end(JSON.stringify(single ? rows[0] || null : rows))
})

function snapshot() {
  const availableActions = []
  if (!ticket) availableActions.push('request_support')
  if (conversation?.controlMode !== 'human') availableActions.push('request_human')
  if (ticket) availableActions.push(...(['closed', 'resolved'].includes(ticket.status) ? ['still_broken'] : ['confirm_working']))
  if (role === 'admin') availableActions.push('takeover', 'return_to_ai', 'set_status', 'set_priority')
  return { accepted: true, conversation, ticket, work, messages: messages.filter(message => role === 'admin' || !message.isInternalNote), devices: [{ id: D, name: 'QA Work Laptop', hostname: 'QA-LAPTOP', supportStatus: 'enrolled', lastSeenAt: new Date().toISOString() }], availableActions, nextBefore: null }
}
function ensureConversation() {
  if (!conversation) conversation = { id: C, title: 'Outlook disconnected', ticketId: null, controlMode: 'ai', revision: 1, updatedAt: new Date().toISOString() }
}
function ensureTicket() {
  ensureConversation()
  if (!ticket) ticket = { id: T, ticketNumber: 123, status: 'open', title: 'Outlook disconnected', priority: 'medium', assignedTo: null }
  conversation.ticketId = T
}
async function waitForServer() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base, { signal: AbortSignal.timeout(1500) })).ok) return } catch {}
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Local Next server did not start.')
}

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  (existsSync('/usr/lib/chromium/chromium') ? '/usr/bin/chromium' : chromium.executablePath())
if (!existsSync(executablePath)) throw new Error('Browser QA requires an installed Chromium executable. No download or external application request was attempted.')
await mkdir(output, { recursive: true })
await new Promise(resolve => dbServer.listen(4123, '127.0.0.1', resolve))
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-H', '127.0.0.1', '-p', '4175'], {
  cwd: appRoot, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: database, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'qa-anon-key', SUPABASE_SERVICE_ROLE_KEY: 'qa-service-key', OPENAI_API_KEY: 'qa-unused' },
})
let serverLog = ''
server.stdout.on('data', chunk => { serverLog = (serverLog + chunk).slice(-3000) })
server.stderr.on('data', chunk => { serverLog = (serverLog + chunk).slice(-3000) })
let browser
try {
  await waitForServer()
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] })
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  const jwt = [Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'), Buffer.from(JSON.stringify({ sub: U, role: 'authenticated', aud: 'authenticated', exp: expiresAt })).toString('base64url'), 'synthetic-signature'].join('.')
  const session = { access_token: jwt, refresh_token: 'synthetic-refresh', token_type: 'bearer', expires_in: 3600, expires_at: expiresAt, user }
  await context.addCookies([{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain: '127.0.0.1', path: '/', sameSite: 'Lax' }])
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (![new URL(base).origin, new URL(database).origin].includes(url.origin)) { await route.abort(); return }
    if (!url.pathname.startsWith('/api/')) { await route.continue(); return }
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (url.pathname === '/api/ai/ghost-context') return reply({ context: null })
    if (!url.pathname.startsWith('/api/support/')) return reply({ error: 'No synthetic handler for this API.' }, 501)
    if (route.request().method() === 'GET') {
      if (failSnapshots) return reply({ error: 'Support conversations are temporarily unavailable. Please retry.' }, 503)
      if (url.pathname === '/api/support/admin') return reply({ connectionConfigured: false, bindings: [], jobs: [{ id: 'synthetic-job', state: 'waiting_device', phase: 'diagnostics', attempts: 1, updatedAt: new Date().toISOString(), code: 'device_connection_unconfigured', customerSummary: 'A support operator needs to connect the device.', evidence: { synthetic: true, observed: 'No command was run.' } }] })
      if (url.pathname === '/api/support/conversations') return reply({ conversations: conversation ? [{ ...conversation, ticket, work }] : [] })
      ensureConversation(); return reply(snapshot())
    }
    const body = route.request().postDataJSON()
    const requestId = body.clientMessageId || body.requestId
    assert.ok(requestId, 'Every mutation must include a stable request UUID.')
    if (url.pathname === '/api/support/messages') deliveries.push(body)
    if (receipts.has(requestId)) {
      const saved = receipts.get(requestId)
      assert.deepEqual(body, saved.payload, 'An uncertain replay changed its payload.')
      return reply(saved.result)
    }
    if (url.pathname === '/api/support/messages') {
      ensureConversation()
      if (/fix/i.test(body.message) && !body.internalNote) ensureTicket()
      if (role === 'admin' && !body.internalNote) { conversation.controlMode = 'human'; if (ticket) ticket.assignedTo = U }
      const message = { id: randomUUID(), clientMessageId: requestId, senderType: role === 'admin' ? 'agent' : 'client', body: body.message, createdAt: new Date().toISOString(), isInternalNote: body.internalNote === true }
      messages.push(message); conversation.revision++; conversation.updatedAt = message.createdAt
      const result = { ...snapshot(), acceptedMessage: message }
      receipts.set(requestId, { payload: body, result })
      if (dropNextMessage) { dropNextMessage = false; return route.abort('failed') }
      return reply(result)
    }
    if (url.pathname === '/api/support/tickets') {
      ensureTicket(); ticket.title = body.title; conversation.title = body.title
      const result = snapshot(); receipts.set(requestId, { payload: body, result }); return reply(result)
    }
    if (url.pathname.endsWith('/actions')) {
      actions.push(body); ensureConversation()
      if (body.action === 'request_support') ensureTicket()
      if (['takeover', 'request_human'].includes(body.action)) { conversation.controlMode = 'human'; if (ticket) ticket.assignedTo = U }
      if (body.action === 'return_to_ai') conversation.controlMode = 'ai'
      if (body.action === 'still_broken') { ensureTicket(); ticket.status = 'open'; work = { state: 'queued', customerSummary: 'Your reply is saved. We are checking the issue again.' } }
      if (body.action === 'confirm_working') { ensureTicket(); ticket.status = 'resolved' }
      if (body.action === 'set_priority') ticket.priority = body.priority
      if (body.action === 'set_status') {
        if (['resolved', 'closed'].includes(body.status) && (body.resolutionNote || '').length < 12) return reply({ error: 'Record resolution evidence before resolving or closing this request.' }, 400)
        ticket.status = body.status
      }
      conversation.revision++
      const result = snapshot(); receipts.set(requestId, { payload: body, result }); return reply(result)
    }
    return reply({ error: 'Unknown synthetic action.' }, 400)
  })
  const page = await context.newPage()
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(`${base}/portal/atlas`)
  await page.getByRole('heading', { name: 'Atlas & support', exact: true }).waitFor()
  await page.getByRole('textbox', { name: 'Message Atlas and Kocre support' }).fill('Please fix Outlook desktop; web mail still works.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByRole('button', { name: 'Retry safely', exact: true }).waitFor()
  const originalId = deliveries[0].clientMessageId
  await page.reload()
  await page.getByRole('button', { name: 'Retry safely', exact: true }).click()
  await page.waitForURL(`**conversation=${C}`)
  await page.getByText('KIT-123', { exact: false }).first().waitFor()
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].clientMessageId, originalId)
  assert.equal(messages.filter(message => message.clientMessageId === originalId).length, 1)
  assert.equal(await page.getByRole('textbox', { name: 'Message Atlas and Kocre support' }).inputValue(), '')
  assert.equal(await page.getByText('Please fix Outlook desktop; web mail still works.', { exact: true }).count(), 1)
  console.log('PASS: uncertain delivery survives reload and replays one canonical message')
  await page.screenshot({ path: path.join(output, 'atlas-desktop.png'), fullPage: true })

  failSnapshots = true
  await page.reload()
  await page.getByRole('alert').filter({ hasText: 'temporarily unavailable' }).first().waitFor()
  failSnapshots = false
  await page.getByRole('button', { name: 'Refresh updates' }).click()
  await page.getByText('Please fix Outlook desktop; web mail still works.', { exact: true }).waitFor()
  console.log('PASS: unavailable first load is readable and recoverable')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Your conversations' }).click()
  assert.ok(await page.getByRole('button', { name: /Outlook disconnected/ }).isVisible())
  await page.getByRole('button', { name: 'Your conversations' }).click()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Mobile layout overflows horizontally.')
  await page.screenshot({ path: path.join(output, 'atlas-mobile.png'), fullPage: true })
  console.log('PASS: mobile history, composer, and page width')

  ticket.status = 'closed'
  await page.goto(`${base}/portal/tickets/${T}`)
  await page.getByRole('button', { name: 'Still broken', exact: true }).click()
  await page.getByText('Your reply is saved. We are checking the issue again.', { exact: true }).waitFor()
  assert.equal(ticket.id, T); assert.equal(ticket.status, 'open')
  assert.ok(actions.some(action => action.action === 'still_broken'))
  console.log('PASS: closed legacy ticket reopens the same conversation')

  role = 'admin'
  await page.setViewportSize({ width: 1360, height: 1000 })
  await page.goto(`${base}/admin/tickets/${T}`)
  await page.getByText('device_connection_unconfigured', { exact: true }).waitFor()
  await page.getByText('Recorded evidence · staff only', { exact: true }).click()
  await page.getByText(/No command was run/).waitFor()
  await page.getByRole('button', { name: 'Take over', exact: true }).click()
  await page.getByText('Human handling', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Return to AI', exact: true }).click()
  await page.getByText('AI handling', { exact: true }).waitFor()
  await page.getByPlaceholder('Capture internal context, handoff notes, blockers, or risks.').fill('Private operator evidence; do not publish.')
  await page.getByRole('button', { name: 'Add Internal Note', exact: true }).click()
  await page.getByText('Private operator evidence; do not publish.', { exact: true }).waitFor()
  assert.equal(conversation.controlMode, 'ai')
  await page.getByPlaceholder('Send a clear update to the client.', { exact: false }).fill('I am taking over and checking your Outlook connection.')
  await page.getByRole('button', { name: 'Send reply & take over', exact: true }).click()
  await page.getByText('Human handling', { exact: true }).waitFor()
  assert.ok(deliveries.some(item => item.internalNote === true))
  assert.equal(conversation.controlMode, 'human')
  assert.deepEqual(directWrites, [])
  console.log('PASS: takeover/return, private notes, and public reply ownership use shared APIs')

  role = 'client'
  await page.goto(`${base}/portal/atlas?conversation=${C}`)
  await page.getByText('I am taking over and checking your Outlook connection.', { exact: true }).waitFor()
  assert.equal(await page.getByText('Private operator evidence; do not publish.', { exact: true }).count(), 0)
  assert.deepEqual(pageErrors, [])
  console.log('PASS: customer thread excludes internal notes; no browser runtime errors')
  console.log(JSON.stringify({ screenshots: output, directTicketOrMessageWrites: directWrites.length, pageErrors: pageErrors.length }))
} catch (error) {
  console.error(error.stack)
  console.error('Local server log:', serverLog)
  process.exitCode = 1
} finally {
  await browser?.close()
  server.kill('SIGTERM')
  dbServer.closeAllConnections()
  await new Promise(resolve => dbServer.close(resolve))
}
