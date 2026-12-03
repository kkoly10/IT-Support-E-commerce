import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import * as ticketPrompts from '../lib/ghost/ticket-prompts.js'
import * as reasoningPrompts from '../lib/ghost/reasoning-prompts.js'
import * as supportUi from '../lib/support-ui.js'
import { aiDatabase } from './helpers/ai-route-harness.mjs'

const usableKnowledge = {
  title: 'Restore the stopped print service',
  short_summary: 'Restarted the stopped service and verified that the test print completed.',
  problem: 'The workstation could not send jobs to its configured printer.',
  likely_cause: 'The print service was stopped.',
  steps_taken: ['Confirmed the stopped service.', 'Started the service.', 'Verified a successful test print.'],
  reusable_fix_guidance: 'Check the service state and verify a test print after restoring it.',
  future_prevention_note: 'Review the service failure logs if the issue recurs.',
}

// Dependency substitution only: core, its OpenAI wrapper and the real ticket,
// knowledge and audit persistence modules execute without a network or live DB.
async function executeModule(name, dependencies, logs) {
  const filename = fileURLToPath(new URL(`../lib/ghost/${name}.js`, import.meta.url))
  let source = await fs.readFile(filename, 'utf8')
  const exports = [...source.matchAll(/^export\s+(?:async\s+)?function\s+(\w+)/gm)].map(match => match[1])
  source = source.replace(/^import\s+\{([\s\S]*?)\}\s+from\s+(['"])([^'"\n]+)\2[ \t]*;?/gm,
    (_match, names, _quote, specifier) => {
      if (!dependencies[specifier]) throw new Error(`Unhandled Ghost test dependency: ${specifier}`)
      return `const { ${names} } = __dependencies[${JSON.stringify(specifier)}];`
    })
  source = source.replace(/^export\s+(?=(?:async\s+)?function\b)/gm, '')
  const sandbox = {
    __dependencies: dependencies, __exports: null,
    process: { env: { NEXT_PUBLIC_SUPABASE_URL: 'https://qa.invalid', SUPABASE_SERVICE_ROLE_KEY: 'qa-not-a-secret' } },
    console: { error: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    fetch: async () => { throw new Error('Unexpected live network call in Ghost tests') },
  }
  vm.createContext(sandbox)
  new vm.Script(`'use strict';\n${source}\n__exports = { ${exports.join(', ')} };`, { filename }).runInContext(sandbox)
  return sandbox.__exports
}

async function ghostFixture({ status = 'open', data = usableKnowledge, providerError, seed = {} } = {}) {
  const db = aiDatabase({
    tickets: [{ id: 'qa-ticket', status, title: 'Printer stopped working', description: 'Jobs cannot print.', organization_id: 'qa-org' }],
    kb_sop_drafts: [], kb_articles: [], ghost_activity_logs: [],
    ...seed,
  })
  const calls = [], logs = []
  const databaseBoundary = { '@supabase/supabase-js': { createClient: () => db } }
  const ai = await executeModule('ai', {
    '../ai/openai.js': {
      async createAiJson(options) {
        calls.push(structuredClone(options))
        if (providerError) throw providerError
        return { data: structuredClone(data) }
      },
    },
  }, logs)
  const loaders = await executeModule('ticket-loaders', databaseBoundary, logs)
  const knowledge = await executeModule('knowledge', databaseBoundary, logs)
  const audit = await executeModule('audit', databaseBoundary, logs)
  const core = await executeModule('core', {
    './ai.js': ai,
    './ticket-loaders': loaders,
    './ticket-prompts': ticketPrompts,
    './knowledge': knowledge,
    './reasoning-loaders': {},
    './reasoning-prompts': reasoningPrompts,
    '../support-ui': supportUi,
    './audit': audit,
  }, logs)
  return { ...core, db, calls, logs }
}

const businessWrites = db => db.writes.filter(write => write.table !== 'ghost_activity_logs')
const statusWrites = db => db.writes.filter(write => write.table === 'tickets' && Object.hasOwn(write.values, 'status'))

for (const status of ['open', 'in_progress', 'waiting_on_client']) {
  test(`knowledge publication rejects an ${status} request before AI or business effects`, async () => {
    const qa = await ghostFixture({ status })
    await assert.rejects(qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish'), /resolved or closed/)
    assert.equal(qa.db.tables.tickets[0].status, status)
    assert.equal(qa.calls.length, 0)
    assert.deepEqual(businessWrites(qa.db), [])
    assert.equal(qa.db.tables.ghost_activity_logs[0].outcome_status, 'error')
  })
}

test('knowledge provider failure preserves the resolved ticket and cannot write knowledge', async () => {
  const qa = await ghostFixture({ status: 'resolved', providerError: new Error('Provider unavailable') })
  await assert.rejects(qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish'), /Provider unavailable/)
  assert.equal(qa.db.tables.tickets[0].status, 'resolved')
  assert.deepEqual(businessWrites(qa.db), [])
  assert.equal(qa.db.tables.ghost_activity_logs[0].outcome_status, 'error')
  assert.equal(qa.calls[0].workload, 'ghost')
})

test('invalid knowledge content is rejected before every persistence side effect', async () => {
  const invalid = [
    {},
    { ...usableKnowledge, title: '  ' },
    { ...usableKnowledge, short_summary: null },
    { ...usableKnowledge, problem: [] },
    { ...usableKnowledge, steps_taken: [] },
    { ...usableKnowledge, steps_taken: [''] },
    { ...usableKnowledge, steps_taken: [{ invented: 'step' }] },
    { ...usableKnowledge, reusable_fix_guidance: '\n' },
  ]
  for (const data of invalid) {
    const qa = await ghostFixture({ status: 'resolved', data })
    await assert.rejects(qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish'), /AI returned/)
    assert.equal(qa.db.tables.tickets[0].status, 'resolved')
    assert.deepEqual(businessWrites(qa.db), [])
  }
})

for (const [stage, table, action, predicate] of [
  ['knowledge draft insert', 'kb_sop_drafts', 'insert'],
  ['internal knowledge note', 'ticket_messages', 'insert'],
  ['article publication', 'kb_articles', 'insert'],
  ['published-draft status', 'kb_sop_drafts', 'update', values => values.status === 'published'],
]) {
  test(`knowledge publication preserves terminal status after a failed ${stage}`, async () => {
    const qa = await ghostFixture({ status: 'resolved' })
    qa.db.failNext(table, action, predicate)
    await assert.rejects(qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish'))
    assert.equal(qa.db.tables.tickets[0].status, 'resolved')
    assert.deepEqual(statusWrites(qa.db), [])
    assert.equal(qa.db.tables.ghost_activity_logs.at(-1).outcome_status, 'error')
    if (stage === 'published-draft status') {
      assert.equal(qa.db.tables.kb_articles.length, 1)
      assert.equal(qa.db.tables.kb_sop_drafts[0].status, 'draft')
    }
  })
}

for (const failure of ['article', 'draft-status']) {
  test(`updating existing knowledge propagates ${failure} failure without changing terminal status`, async () => {
    const qa = await ghostFixture({ status: 'closed', seed: {
      kb_sop_drafts: [{ id: 'existing-draft', ticket_id: 'qa-ticket', status: 'draft' }],
      kb_articles: [{ id: 'existing-article', source_draft_id: 'existing-draft', status: 'published' }],
    } })
    if (failure === 'article') qa.db.failNext('kb_articles', 'update')
    else qa.db.failNext('kb_sop_drafts', 'update', values => values.status === 'published')
    await assert.rejects(qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish'))
    assert.equal(qa.db.tables.tickets[0].status, 'closed')
    assert.deepEqual(statusWrites(qa.db), [])
    assert.equal(qa.db.tables.kb_articles.length, 1)
  })
}

test('successful knowledge publication never writes a ticket status', async () => {
  const qa = await ghostFixture({ status: 'resolved' })
  const result = await qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish')
  assert.equal(result.success, true)
  assert.equal(result.updatedStatus, 'resolved')
  assert.equal(qa.db.tables.tickets[0].status, 'resolved')
  assert.deepEqual(businessWrites(qa.db).map(write => `${write.table}:${write.action}`), [
    'kb_sop_drafts:insert', 'ticket_messages:insert', 'kb_articles:insert', 'kb_sop_drafts:update',
  ])
  assert.equal(qa.db.tables.ticket_messages[0].is_internal_note, true)
  assert.equal(qa.db.tables.kb_sop_drafts[0].status, 'published')
  assert.equal(result.articleId, qa.db.tables.kb_articles[0].id)
  assert.deepEqual(statusWrites(qa.db), [])
})

for (const status of ['resolved', 'closed']) {
  test(`successful publication preserves an already ${status} ticket`, async () => {
    const qa = await ghostFixture({ status })
    const result = await qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish')
    assert.equal(result.success, true)
    assert.equal(result.updatedStatus, status)
    assert.equal(qa.db.tables.tickets[0].status, status)
    assert.match(result.message, new RegExp(`remains ${status}`))
    assert.deepEqual(statusWrites(qa.db), [])
  })
}

test('knowledge publication has no ticket status update dependency', async () => {
  const qa = await ghostFixture({ status: 'closed' })
  qa.db.failNext('tickets', 'update')
  const result = await qa.runGhostTicketAction('qa-ticket', 'resolve_and_publish')
  assert.equal(result.success, true)
  assert.equal(result.updatedStatus, 'closed')
  assert.equal(qa.db.tables.tickets[0].status, 'closed')
  assert.equal(qa.db.tables.kb_articles[0].status, 'published')
  assert.deepEqual(statusWrites(qa.db), [])
})

test('empty or nontext coach replies cannot be reported as successful suggestions', async () => {
  for (const suggested_reply of [undefined, '', ' \n ', { text: 'wrong shape' }]) {
    const qa = await ghostFixture({ data: { suggested_reply } })
    await assert.rejects(qa.getTicketCoachSuggestion('qa-ticket'), /empty or invalid suggested reply/)
    assert.deepEqual(businessWrites(qa.db), [])
    assert.equal(qa.db.tables.ghost_activity_logs.at(-1).outcome_status, 'error')
  }
})

test('empty standalone follow-up cannot be returned as a successful draft', async () => {
  const qa = await ghostFixture({ data: { draft: ' \n ' } })
  await assert.rejects(qa.getTicketFollowupDraft('qa-ticket', 'still_working'), /empty or invalid follow-up draft/)
  assert.deepEqual(businessWrites(qa.db), [])
})

for (const action of ['waiting_on_client_followup', 'request_access_details']) {
  test(`${action} rejects empty output before changing ticket status`, async () => {
    const qa = await ghostFixture({ data: { draft: '\n' } })
    await assert.rejects(qa.runGhostTicketAction('qa-ticket', action), /empty or invalid/)
    assert.equal(qa.db.tables.tickets[0].status, 'open')
    assert.deepEqual(businessWrites(qa.db), [])
  })
}

test('valid reply text remains a suggestion for the operator', async () => {
  const coach = await ghostFixture({ data: { suggested_reply: ' Please confirm whether the test print worked. ' } })
  const suggestion = await coach.getTicketCoachSuggestion('qa-ticket')
  assert.equal(suggestion.suggested_reply, 'Please confirm whether the test print worked.')
  assert.deepEqual(businessWrites(coach.db), [])

})

for (const action of ['waiting_on_client_followup', 'request_access_details']) {
  for (const status of ['open', 'in_progress', 'closed']) {
    test(`${action} prepares a draft without sending or changing an ${status} request`, async () => {
      const qa = await ghostFixture({ status, data: { draft: ' Please send the error text. ', suggested_status: 'waiting_on_client' } })
      const result = await qa.runGhostTicketAction('qa-ticket', action)
      assert.equal(result.success, true)
      assert.equal(result.draft, 'Please send the error text.')
      assert.equal(result.suggested_status, 'waiting_on_client')
      assert.equal(Object.hasOwn(result, 'updatedStatus'), false)
      assert.match(result.message, /status is unchanged/)
      assert.equal(qa.db.tables.tickets[0].status, status)
      assert.deepEqual(businessWrites(qa.db), [])
      assert.equal(qa.db.tables.ticket_messages.length, 0)
    })
  }
}

test('standalone KB generation still requires a terminal ticket and never publishes automatically', async () => {
  const open = await ghostFixture()
  await assert.rejects(open.generateTicketKnowledgeDraft('qa-ticket'), /resolved or closed/)
  assert.equal(open.calls.length, 0)
  assert.deepEqual(businessWrites(open.db), [])

  const terminal = await ghostFixture({ status: 'resolved' })
  const result = await terminal.generateTicketKnowledgeDraft('qa-ticket')
  assert.equal(result.draftId, terminal.db.tables.kb_sop_drafts[0].id)
  assert.equal(terminal.db.tables.kb_sop_drafts[0].status, 'draft')
  assert.equal(terminal.db.tables.ticket_messages[0].is_internal_note, true)
  assert.equal(terminal.db.tables.kb_articles.length, 0)
  assert.deepEqual(statusWrites(terminal.db), [])
})
