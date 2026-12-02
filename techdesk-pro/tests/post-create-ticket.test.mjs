import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'
import { aiDatabase } from './helpers/ai-route-harness.mjs'

const sourceFile = new URL('../app/api/ai/post-create-ticket/route.js', import.meta.url)
const ticketId = 'qa-post-create-ticket'
const triageSuccess = () => Response.json({ success: true, triage: { ai_summary: 'PRIVATE_TRIAGE_NARRATIVE' } })
const draftSuccess = () => Response.json({
  resolved: false, suggested: true, suggested_reply: 'PRIVATE_INTERNAL_DRAFT',
  admin_note: 'PRIVATE_OPERATOR_NOTE', confidence: 0.97,
})
const request = payload => new Request('https://qa.invalid/api/ai/post-create-ticket', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
})

async function fixture({
  authError, callerOrg = 'qa-org', ticketOrg = 'qa-org',
  internalKey = 'qa-internal-token-not-a-real-key', responses = [triageSuccess, draftSuccess],
} = {}) {
  const db = aiDatabase({ tickets: [{ id: ticketId, organization_id: ticketOrg, status: 'open' }] })
  const calls = [], logs = [], timeouts = []
  const deps = {
    '@supabase/supabase-js': { createClient: () => db },
    '../../../../lib/supabase/route-auth': {
      requireUser: async () => authError || { user: { id: 'qa-user' }, profile: { role: 'client', organization_id: callerOrg } },
      assertResourceOrg: (orgId, profile) => orgId === profile.organization_id
        ? null : { error: 'Not authorized for this resource.', status: 403 },
    },
  }
  let source = await fs.readFile(sourceFile, 'utf8')
  // Inject external boundaries and execute the actual orchestration body.
  source = source.replace(/^import\s+\{([\s\S]*?)\}\s+from\s+(['"])([^'"\n]+)\2[ \t]*;?/gm,
    (_match, names, _quote, specifier) => `const { ${names} } = __deps[${JSON.stringify(specifier)}];`)
  source = source.replace(/^export\s+(?=(?:async\s+)?function\b|const\b)/gm, '')
  const sandbox = {
    __deps: deps, __route: null, Response, URL,
    process: { env: {
      NEXT_PUBLIC_SUPABASE_URL: 'https://qa.invalid', SUPABASE_SERVICE_ROLE_KEY: 'qa-placeholder',
      ...(internalKey ? { INTERNAL_API_KEY: internalKey } : {}),
    } },
    AbortSignal: { timeout(ms) { timeouts.push(ms); return new AbortController().signal } },
    console: { error: (...args) => logs.push(args) },
    fetch: async (url, init) => {
      calls.push({ url, init })
      const next = responses[calls.length - 1]
      if (!next) throw new Error('Unexpected extra internal request')
      return typeof next === 'function' ? next(url, init) : next
    },
  }
  vm.createContext(sandbox)
  new vm.Script(`${source}\n__route = { POST, maxDuration };`, { filename: sourceFile.pathname }).runInContext(sandbox)
  return { ...sandbox.__route, db, calls, logs, timeouts }
}

function assertNoInternalText(value) {
  const rendered = JSON.stringify(value)
  for (const privateText of ['PRIVATE_', 'qa-internal-token', 'sensitive transport failure']) {
    assert.equal(rendered.includes(privateText), false, `Private text escaped: ${privateText}`)
  }
}

test('post-create rejects an unauthenticated caller before reads, notes or internal requests', async () => {
  const route = await fixture({ authError: { error: 'Authentication required.', status: 401 } })
  assert.equal((await route.POST(request({ ticketId }))).status, 401)
  assert.equal(route.db.operations.length, 0)
  assert.equal(route.calls.length, 0)
})

test('post-create rejects another organization without dispatching or writing notes', async () => {
  const route = await fixture({ ticketOrg: 'other-org' })
  assert.equal((await route.POST(request({ ticketId }))).status, 403)
  assert.equal(route.calls.length, 0)
  assert.equal(route.db.writes.length, 0)
})

test('post-create handles missing identities and lookup failures without dispatching', async t => {
  await t.test('missing ticket id', async () => {
    const route = await fixture()
    assert.equal((await route.POST(request({}))).status, 400)
    assert.equal(route.db.operations.length, 0)
    assert.equal(route.calls.length, 0)
  })
  await t.test('missing ticket', async () => {
    const route = await fixture()
    route.db.tables.tickets.length = 0
    assert.equal((await route.POST(request({ ticketId }))).status, 404)
    assert.equal(route.calls.length, 0)
  })
  await t.test('lookup outage is not a missing ticket', async () => {
    const route = await fixture()
    route.db.failNext('tickets', 'select')
    const response = await route.POST(request({ ticketId }))
    assert.equal(response.status, 500)
    assert.equal(route.calls.length, 0)
    assert.equal(route.db.writes.length, 0)
  })
})

test('missing internal configuration preserves the recorded skip behavior without unauthenticated calls', async () => {
  const route = await fixture({ internalKey: null })
  const response = await route.POST(request({ ticketId }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { success: true, skipped: true, ticketSaved: true })
  assert.equal(route.calls.length, 0)
  assert.equal(route.db.tables.ticket_messages.length, 1)
  assert.equal(route.db.tables.ticket_messages[0].is_internal_note, true)
  assert.equal(route.db.tables.tickets[0].status, 'open')
})

test('an unrecorded configuration skip cannot be reported as successful', async () => {
  const route = await fixture({ internalKey: null })
  route.db.failNext('ticket_messages', 'insert')
  const response = await route.POST(request({ ticketId }))
  const body = await response.json()
  assert.equal(response.status, 500)
  assert.equal(body.success, false)
  assert.equal(body.skipped, true)
  assert.equal(body.ticketSaved, true)
  assert.equal(body.noteSaved, false)
  assert.equal(route.calls.length, 0)
})

test('successful stages return only safe flags and have bounded authenticated internal requests', async () => {
  const route = await fixture()
  const response = await route.POST(request({ ticketId }))
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.deepEqual(body, {
    success: true, ticketSaved: true, triage: { success: true },
    autoResolve: { resolved: false, suggested: true },
  })
  assert.deepEqual(route.calls.map(call => call.url), [
    'https://qa.invalid/api/ai/triage-ticket', 'https://qa.invalid/api/ai/auto-resolve',
  ])
  for (const { init } of route.calls) {
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), { ticketId })
    assert.equal(init.headers.Authorization, 'Bearer qa-internal-token-not-a-real-key')
    assert.ok(init.signal instanceof AbortSignal)
    assert.equal(init.redirect, 'error')
  }
  assert.deepEqual(route.timeouts, [100000, 100000])
  assert.ok(route.maxDuration * 1000 > route.timeouts.reduce((total, value) => total + value, 0))
  assertNoInternalText(body)
  assertNoInternalText(route.logs)
  assert.equal(route.db.tables.tickets[0].status, 'open')
})

test('a correctly skipped AutoResolve stage is an orchestration success without a public draft', async () => {
  const route = await fixture({ responses: [triageSuccess, () => Response.json({ resolved: false, message: 'PRIVATE_SKIP_REASON' })] })
  const response = await route.POST(request({ ticketId }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.success, true)
  assert.deepEqual(body.autoResolve, { resolved: false, suggested: false })
  assertNoInternalText(body)
})

test('non-OK triage stops the workflow, preserves the ticket and hides internal error content', async () => {
  const route = await fixture({ responses: [() => Response.json({ error: 'PRIVATE_PROVIDER_ERROR' }, { status: 503 })] })
  const response = await route.POST(request({ ticketId }))
  const body = await response.json()
  assert.equal(response.status, 502)
  assert.equal(body.success, false)
  assert.equal(body.ticketSaved, true)
  assert.equal(body.stage, 'triage')
  assert.equal(body.noteSaved, true)
  assert.equal(route.calls.length, 1)
  assert.equal(route.db.tables.ticket_messages[0].is_internal_note, true)
  assert.match(route.db.tables.ticket_messages[0].body, /HTTP 503/)
  assertNoInternalText([body, route.logs, route.db.tables.ticket_messages])
  assert.equal(route.db.tables.tickets[0].status, 'open')
})

test('non-OK AutoResolve never returns overall success after successful triage', async () => {
  const route = await fixture({ responses: [triageSuccess, () => Response.json({ error: 'PRIVATE_DRAFT_ERROR', suggested_reply: 'PRIVATE_INTERNAL_DRAFT' }, { status: 500 })] })
  const response = await route.POST(request({ ticketId }))
  const body = await response.json()
  assert.equal(response.status, 502)
  assert.equal(body.success, false)
  assert.equal(body.ticketSaved, true)
  assert.equal(body.stage, 'auto_resolve')
  assert.equal(route.calls.length, 2)
  assertNoInternalText([body, route.logs, route.db.tables.ticket_messages])
  assert.equal(route.db.tables.tickets[0].status, 'open')
})

test('HTTP 200 alone cannot make a malformed or semantically failed stage successful', async t => {
  const cases = [
    ['triage missing success', [() => Response.json({})], 'triage', 1],
    ['triage rejected in body', [() => Response.json({ success: false, error: 'PRIVATE_REJECTION' })], 'triage', 1],
    ['triage invalid JSON', [() => new Response('<html>not JSON</html>')], 'triage', 1],
    ['draft invalid result', [triageSuccess, () => Response.json({ resolved: 'false' })], 'auto_resolve', 2],
  ]
  for (const [label, responses, stage, count] of cases) await t.test(label, async () => {
    const route = await fixture({ responses })
    const response = await route.POST(request({ ticketId }))
    const body = await response.json()
    assert.equal(response.status, 502)
    assert.equal(body.success, false)
    assert.equal(body.stage, stage)
    assert.equal(body.code, 'ai_stage_invalid_response')
    assert.equal(route.calls.length, count)
    assertNoInternalText([body, route.logs, route.db.tables.ticket_messages])
  })
})

test('stage timeouts cover fetch and body reads without automatic replay or claims that the ticket failed', async t => {
  const timedOut = () => { const error = new Error('sensitive transport failure'); error.name = 'TimeoutError'; throw error }
  const bodyTimedOut = () => ({ ok: true, json: timedOut })
  const cases = [
    ['triage request', [timedOut], 'triage', 1],
    ['triage response body', [bodyTimedOut], 'triage', 1],
    ['draft request', [triageSuccess, timedOut], 'auto_resolve', 2],
    ['draft response body', [triageSuccess, bodyTimedOut], 'auto_resolve', 2],
  ]
  for (const [label, responses, stage, count] of cases) await t.test(label, async () => {
    const route = await fixture({ responses })
    const response = await route.POST(request({ ticketId }))
    const body = await response.json()
    assert.equal(response.status, 504)
    assert.equal(body.ticketSaved, true)
    assert.equal(body.success, false)
    assert.equal(body.stage, stage)
    assert.equal(body.code, 'ai_stage_timeout')
    assert.equal(route.calls.length, count)
    assert.match(route.db.tables.ticket_messages[0].body, /could not confirm completion/)
    assert.equal(route.db.tables.tickets[0].status, 'open')
    assertNoInternalText([body, route.logs, route.db.tables.ticket_messages])
  })
})

test('transport failure remains a safe stage failure even when its internal note cannot be saved', async () => {
  const route = await fixture({ responses: [triageSuccess, () => { throw new TypeError('sensitive transport failure') }] })
  route.db.failNext('ticket_messages', 'insert')
  const response = await route.POST(request({ ticketId }))
  const body = await response.json()
  assert.equal(response.status, 502)
  assert.equal(body.success, false)
  assert.equal(body.ticketSaved, true)
  assert.equal(body.stage, 'auto_resolve')
  assert.equal(body.code, 'ai_stage_connection')
  assert.equal(body.noteSaved, false)
  assert.equal(route.calls.length, 2)
  assert.equal(route.db.tables.ticket_messages.length, 0)
  assertNoInternalText([body, route.logs])
})
