import test from 'node:test'
import assert from 'node:assert/strict'
import { aiDatabase, loadAiRoute, request, AiProviderError } from './helpers/ai-route-harness.mjs'

const ticketId = 'qa-ticket'
const validTriage = {
  ai_category: 'email_collaboration', ai_priority_recommendation: 'medium',
  ai_difficulty: 'easy', ai_estimated_time: '10 minutes', ai_access_needed: true,
  ai_can_auto_resolve: false, ai_confidence: 0.92, ai_project_flag: false,
  ai_escalation_needed: false, ai_summary: 'Investigate the reported email delivery issue.',
}
const validDraft = {
  can_resolve: true, confidence: 0.96, auto_reply: 'Your existing support requests appear on the Tickets page.',
  admin_note: 'Prepared portal navigation guidance for operator review.', difficulty: 'easy', estimated_time: '5 minutes',
}
const validTraining = {
  title: 'Email troubleshooting', difficulty: 'beginner', estimated_time: '15 minutes',
  why_it_matters: 'Collecting accurate evidence makes support faster.',
  key_concepts: ['Delivery: whether a message reaches its recipient.'],
  step_by_step: [{ title: 'Read the error', explanation: 'Record the exact error before making changes.', pro_tip: null }],
  common_client_scenarios: [{ client_says: 'My email will not send.', what_it_means: 'Delivery needs investigation.', how_to_fix: 'Collect the error and check the affected account.' }],
  quick_reference: ['Record the affected account and time.'], what_to_escalate: 'Escalate suspected account compromise.',
}
function lesson(lessonNumber = 1, final = false) {
  return {
    lesson_title: 'Recognize suspicious email', lesson_number: lessonNumber,
    content: [{ type: 'text', heading: 'Check the sender', title: null, body: 'Inspect the address before opening an unexpected link.' }],
    key_takeaways: ['Check the sender.', 'Avoid unexpected links.', 'Report suspicious mail.'],
    quiz: final ? Array.from({ length: 5 }, (_, i) => ({
      question: `Which action is safest in example ${i + 1}?`,
      options: ['Report the message.', 'Open the attachment.', 'Share a password.', 'Ignore the sender.'],
      correct: 0, explanation: 'Report suspicious messages through your organization support process.',
    })) : null,
  }
}
function ticketDb(overrides = {}) {
  return aiDatabase({ tickets: [{
    id: ticketId, organization_id: 'qa-org', title: 'QA support request',
    description: 'Synthetic route-boundary test data.', status: 'open', category: 'helpdesk', priority: 'medium',
    organization: { id: 'qa-org', name: 'QA Organization', plan: 'remote' }, creator: { full_name: 'QA User' },
    ai_category: 'portal_account', ai_can_auto_resolve: true, ai_confidence: 0.95,
    ai_access_needed: false, ai_project_flag: false, ai_escalation_needed: false,
    ...overrides,
  }] })
}
function documentDb() {
  const db = aiDatabase({ document_jobs: [{
    id: 'qa-document', organization_id: 'qa-org', status: 'pending', job_type: 'document_summary',
    input_files: ['qa-org/scan.pdf', 'qa-org/screen.png', 'qa-org/context.txt'], description: 'Summarize these QA files.',
  }] })
  db.files.set('qa-org/scan.pdf', new Blob(['%PDF-1.7\nQA PDF fixture'], { type: 'application/pdf' }))
  db.files.set('qa-org/screen.png', new Blob(['QA image bytes'], { type: 'image/png' }))
  db.files.set('qa-org/context.txt', new Blob(['QA text context'], { type: 'text/plain' }))
  return db
}
const routeRequests = [
  ['ai/triage-ticket', { ticketId }],
  ['ai/auto-resolve', { ticketId }],
  ['ai/training', { topic: 'Email support', difficulty: 'beginner' }],
  ['ai/course-lesson', { courseTitle: 'Email safety', lessonNumber: 1, totalLessons: 2, category: 'security' }],
  ['ai/auto-report', { organizationId: 'qa-org', month: '2026-11' }],
  ['process-document', { jobId: 'qa-document' }],
]

test('all migrated routes reject unauthenticated requests before model spend or data access', async t => {
  for (const [routePath, payload] of routeRequests) await t.test(routePath, async () => {
    const route = await loadAiRoute(routePath, { authError: { error: 'Authentication required.', status: 401 } })
    assert.equal((await route.POST(request(payload))).status, 401)
    assert.equal(route.calls.length, 0)
    assert.equal(route.db.operations.length, 0)
    assert.equal(route.db.storageCalls.length, 0)
  })
})

test('client sessions cannot spend through staff-only model routes', async t => {
  for (const [routePath, payload] of routeRequests.filter(([name]) => name !== 'ai/course-lesson')) await t.test(routePath, async () => {
    const route = await loadAiRoute(routePath, { role: 'client' })
    assert.equal((await route.POST(request(payload))).status, 403)
    assert.equal(route.calls.length, 0)
    assert.equal(route.db.writes.length, 0)
  })
})

test('triage persists validated fields and an internal note without changing ticket status', async () => {
  const db = ticketDb()
  const route = await loadAiRoute('ai/triage-ticket', { db, data: validTriage })
  const response = await route.POST(request({ ticketId }))
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).triage, validTriage)
  for (const [key, value] of Object.entries(validTriage)) assert.equal(db.tables.tickets[0][key], value)
  assert.equal(db.tables.tickets[0].status, 'open')
  assert.equal(db.tables.ticket_messages.length, 1)
  assert.equal(db.tables.ticket_messages[0].is_internal_note, true)
  assert.equal(db.tables.ticket_messages[0].ticket_id, ticketId)
  assert.equal(route.calls.length, 1)
})

test('triage rejects malformed model output before any persistence', async t => {
  const cases = [
    ['unknown category', { ...validTriage, ai_category: 'disable_security' }],
    ['unknown priority', { ...validTriage, ai_priority_recommendation: 'critical-plus' }],
    ['unknown difficulty', { ...validTriage, ai_difficulty: 'impossible' }],
    ['boolean encoded as text', { ...validTriage, ai_access_needed: 'false' }],
    ['out-of-range confidence', { ...validTriage, ai_confidence: 1.4 }],
    ['negative confidence', { ...validTriage, ai_confidence: -0.1 }],
    ['missing risk flag', { ...validTriage, ai_escalation_needed: undefined }],
    ['array in place of object', [validTriage]],
    ['empty object', {}],
  ]
  for (const [label, data] of cases) await t.test(label, async () => {
    const db = ticketDb()
    const route = await loadAiRoute('ai/triage-ticket', { db, data })
    assert.equal((await route.POST(request({ ticketId }))).status, 502)
    assert.equal(route.calls.length, 1)
    assert.equal(db.writes.length, 0)
    assert.equal(db.tables.ticket_messages.length, 0)
  })
})

test('triage does not claim success when the ticket update fails', async () => {
  const db = ticketDb()
  db.failNext('tickets', 'update')
  const route = await loadAiRoute('ai/triage-ticket', { db, data: validTriage })
  assert.ok((await route.POST(request({ ticketId }))).status >= 500)
  assert.equal(db.tables.tickets[0].ai_category, 'portal_account')
  assert.equal(db.tables.ticket_messages.length, 0)
})

test('AutoResolve skips unsafe or incomplete stored triage without calling the model', async t => {
  const cases = [
    ['hands-on category', { ai_category: 'accounts_access' }],
    ['access required', { ai_access_needed: true }],
    ['escalation required', { ai_escalation_needed: true }],
    ['project work', { ai_project_flag: true }],
    ['low confidence', { ai_confidence: 0.6 }],
    ['missing access decision', { ai_access_needed: null }],
    ['invalid high confidence', { ai_confidence: 2 }],
  ]
  for (const [label, overrides] of cases) await t.test(label, async () => {
    const db = ticketDb(overrides)
    const route = await loadAiRoute('ai/auto-resolve', { db, data: validDraft })
    const response = await route.POST(request({ ticketId }))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).resolved, false)
    assert.equal(route.calls.length, 0)
    assert.equal(db.tables.tickets[0].status, 'open')
    assert.ok(db.tables.ticket_messages.every(message => message.is_internal_note === true))
  })
})

test('eligible AutoResolve remains an internal draft and never closes or publicly answers the case', async () => {
  const db = ticketDb()
  const route = await loadAiRoute('ai/auto-resolve', { db, data: validDraft })
  const response = await route.POST(request({ ticketId }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.resolved, false)
  assert.equal(body.suggested, true)
  assert.equal(body.suggested_reply, validDraft.auto_reply)
  assert.equal(db.tables.tickets[0].status, 'open')
  assert.equal(db.tables.ticket_messages.length, 1)
  assert.equal(db.tables.ticket_messages[0].is_internal_note, true)
  assert.match(db.tables.ticket_messages[0].body, /DRAFT/i)
  assert.ok(!db.writes.some(write => write.table === 'tickets' && 'status' in write.values))
})

test('AutoResolve rejects malformed eligibility instead of treating string false as approval', async () => {
  const db = ticketDb()
  const route = await loadAiRoute('ai/auto-resolve', { db, data: { ...validDraft, can_resolve: 'false' } })
  assert.equal((await route.POST(request({ ticketId }))).status, 502)
  assert.equal(db.writes.length, 0)
})

test('training returns the nested shape consumed by the admin page', async () => {
  const route = await loadAiRoute('ai/training', { data: validTraining })
  const response = await route.POST(request({ topic: 'Email support', difficulty: 'beginner', serviceArea: 'helpdesk' }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), validTraining)
  assert.equal(route.calls.length, 1)
})

test('training rejects a valid JSON object that lacks usable lesson sections', async () => {
  const route = await loadAiRoute('ai/training', { data: { title: 'Incomplete content' } })
  assert.equal((await route.POST(request({ topic: 'Email support' }))).status, 502)
})

test('course lessons retain ordinary and final-quiz contracts', async t => {
  for (const final of [false, true]) await t.test(final ? 'final lesson' : 'ordinary lesson', async () => {
    const data = lesson(final ? 2 : 1, final)
    const route = await loadAiRoute('ai/course-lesson', { data, role: 'client' })
    const response = await route.POST(request({ courseTitle: 'Email safety', lessonNumber: data.lesson_number, totalLessons: 2, category: 'security' }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), data)
  })
})

test('course lesson rejects an invalid quiz answer index', async () => {
  const data = lesson(2, true)
  data.quiz[0].correct = 4
  const route = await loadAiRoute('ai/course-lesson', { data })
  assert.equal((await route.POST(request({ courseTitle: 'Email safety', lessonNumber: 2, totalLessons: 2, category: 'security' }))).status, 502)
})

test('monthly reports unwrap structured recommendations and persist the public shape', async () => {
  const db = aiDatabase({
    organizations: [{ id: 'qa-org', name: 'QA Organization', plan: 'remote' }],
    training_assignment_status: ['completed', 'completed', 'pending'].map(status => ({ organization_id: 'qa-org', status })),
  })
  const recommendations = ['Review outstanding requests.', 'Confirm the contact list.', 'Review account recovery access.']
  const route = await loadAiRoute('ai/auto-report', { db, data: { recommendations } })
  const response = await route.POST(request({ organizationId: 'qa-org', month: '2026-11' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.recommendations, recommendations)
  assert.equal(body.summary.total_tickets, 0)
  assert.equal(body.summary.sla_compliance, null)
  assert.equal(body.summary.training_compliance, 67)
  const options = route.calls[0].options
  assert.match(options.input[0].content, /Training compliance: 67%/)
  assert.match(options.instructions, /Do not describe incomplete or pending assignments as overdue unless supplied due dates establish that they are past due/)
  assert.match(options.instructions, /When due dates are absent.*without assuming lateness/)
  assert.equal(db.tables.monthly_reports.length, 1)
  assert.equal(db.tables.monthly_reports[0].recommendations, recommendations.join('\n'))
})

test('monthly report survives provider unavailability with accurate statistics and explicit degradation', async () => {
  const db = aiDatabase({ organizations: [{ id: 'qa-org', name: 'QA Organization', plan: 'remote' }] })
  const route = await loadAiRoute('ai/auto-report', {
    db, providerError: new AiProviderError('AI assistance is temporarily unavailable.', { status: 503, code: 'ai_capacity', retryable: true }),
  })
  const response = await route.POST(request({ organizationId: 'qa-org', month: '2026-11' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.recommendations, [])
  assert.equal(typeof body.ai_error, 'string')
  assert.equal(body.summary.total_tickets, 0)
  assert.equal(db.tables.monthly_reports.length, 1)
  assert.equal(db.tables.monthly_reports[0].recommendations, null)
})

test('document processing passes native PDF, image and text inputs and records the actual model', async () => {
  const db = documentDb()
  const route = await loadAiRoute('process-document', { db, data: { summary: 'QA document output' } })
  const response = await route.POST(request({ jobId: 'qa-document' }))
  assert.equal(response.status, 200)
  assert.equal(route.calls.length, 1)
  const blocks = route.calls[0].options.input.flatMap(message => message.content)
  const pdf = blocks.find(block => block.type === 'input_file')
  assert.equal(pdf.filename, 'scan.pdf')
  assert.match(pdf.file_data, /^data:application\/pdf;base64,/)
  const image = blocks.find(block => block.type === 'input_image')
  assert.match(image.image_url, /^data:image\/png;base64,/)
  assert.ok(blocks.some(block => block.type === 'input_text' && block.text.includes('QA text context')))
  assert.equal(db.tables.document_jobs[0].status, 'completed')
  assert.equal(db.tables.document_jobs[0].ai_model_used, 'qa-native-model')
  assert.equal(db.artifacts.size, 1)
  assert.match([...db.artifacts.values()][0], /QA document output/)
})

test('invoice extraction supplies source-only rules and preserves null fields in the saved result', async () => {
  const db = documentDb()
  Object.assign(db.tables.document_jobs[0], {
    job_type: 'invoice_extraction', input_files: ['qa-org/context.txt'], description: 'Extract this QA invoice.',
  })
  db.files.set('qa-org/context.txt', new Blob([
    'Invoice number: QA-INVOICE\nQuantity: 3\nUnit price: USD 6.00\nSubtotal: USD 18.00\nTax: USD 0.00\nTOTAL DUE: USD 18.00',
  ], { type: 'text/plain' }))
  const extracted = {
    vendor_name: null, invoice_number: 'QA-INVOICE', invoice_date: null, due_date: null,
    line_items: [{ description: null, quantity: 3, unit_price: 6, total: null }],
    subtotal: 18, tax: 0, total_amount: 18, payment_terms: null,
  }
  const route = await loadAiRoute('process-document', { db, data: extracted, text: JSON.stringify(extracted) })
  const response = await route.POST(request({ jobId: 'qa-document' }))
  assert.equal(response.status, 200)
  assert.equal(route.calls.length, 1)
  const instructions = route.calls[0].options.instructions
  assert.match(instructions, /Use only values explicitly present in the source document/)
  assert.match(instructions, /Return JSON null for any absent or unreadable field/)
  assert.match(instructions, /Do not calculate or infer missing values/)
  assert.match(instructions, /leave an unprinted line-item total null even if quantity, unit price, or subtotal makes it calculable/)
  assert.match(instructions, /leave an unprinted due date null even when payment terms are given/)
  const saved = JSON.parse([...db.artifacts.values()][0])
  assert.deepEqual(JSON.parse(saved.result), extracted)
  assert.equal(db.tables.document_jobs[0].status, 'completed')
})

test('document artifact upload failure cannot produce a completed job or success response', async () => {
  const db = documentDb()
  db.failNext('document-jobs', 'upload')
  const route = await loadAiRoute('process-document', { db, data: { summary: 'QA document output' } })
  assert.ok((await route.POST(request({ jobId: 'qa-document' }))).status >= 500)
  assert.notEqual(db.tables.document_jobs[0].status, 'completed')
  assert.ok(!db.writes.some(write => write.table === 'document_jobs' && write.values.status === 'completed'))
  assert.equal(db.artifacts.size, 0)
})

test('missing requested document stops partial processing before model spend', async () => {
  const db = documentDb()
  db.files.delete('qa-org/scan.pdf')
  const route = await loadAiRoute('process-document', { db, data: { summary: 'Incomplete source output' } })
  assert.ok((await route.POST(request({ jobId: 'qa-document' }))).status >= 400)
  assert.equal(route.calls.length, 0)
  assert.notEqual(db.tables.document_jobs[0].status, 'completed')
  assert.equal(db.artifacts.size, 0)
})

test('failed final document status write is not reported as completed', async () => {
  const db = documentDb()
  db.failNext('document_jobs', 'update', values => values.status === 'completed')
  const route = await loadAiRoute('process-document', { db, data: { summary: 'QA document output' } })
  assert.ok((await route.POST(request({ jobId: 'qa-document' }))).status >= 500)
  assert.notEqual(db.tables.document_jobs[0].status, 'completed')
})
