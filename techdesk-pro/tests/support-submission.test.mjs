import test from 'node:test'
import assert from 'node:assert/strict'
import { createTicketSubmission, submitSupportReply } from '../lib/support-submission.mjs'

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('a rejected AI fetch leaves the saved ticket available and retry never inserts or dispatches again', async () => {
  const ticket = { id: 'saved-ticket', organization_id: 'client-org' }
  const offline = new TypeError('Failed to fetch')
  let inserts = 0
  let workflowCalls = 0
  const submit = createTicketSubmission({
    save: async () => { inserts += 1; return ticket },
    afterSave: async () => { workflowCalls += 1; throw offline },
  })

  const result = await submit({ title: 'Email not sending' })
  assert.equal(result.ticket, ticket)
  assert.equal(result.postSaveError, offline)
  assert.equal(await submit({ title: 'Email not sending' }), result)
  assert.equal(inserts, 1)
  assert.equal(workflowCalls, 1)
})

test('rapid repeat submissions share the pending request and wait for its attachment work', async () => {
  const saved = deferred()
  const attachmentsFinished = deferred()
  let inserts = 0
  let attachmentCalls = 0
  const fields = { organization_id: 'client-org', created_by: 'client-user', title: 'Printer issue' }
  const submit = createTicketSubmission({
    save: async (input) => {
      assert.deepEqual(input.fields, fields)
      inserts += 1
      return saved.promise
    },
    afterSave: async (ticket, input) => {
      assert.equal(ticket.id, 'one-ticket')
      assert.deepEqual(input.files, ['screenshot.png'])
      attachmentCalls += 1
      await attachmentsFinished.promise
      return { failedUploads: ['screenshot.png'] }
    },
  })

  const first = submit({ fields, files: ['screenshot.png'] })
  const duplicate = submit({ fields, files: ['screenshot.png'] })
  assert.equal(first, duplicate)
  saved.resolve({ id: 'one-ticket' })
  await Promise.resolve()
  await Promise.resolve()
  const duplicateWhileFinishing = submit({ fields, files: ['screenshot.png'] })
  assert.equal(duplicateWhileFinishing, first)
  attachmentsFinished.resolve()

  const result = await first
  assert.equal(result.ticket.id, 'one-ticket')
  assert.deepEqual(result.failedUploads, ['screenshot.png'])
  assert.equal(inserts, 1)
  assert.equal(attachmentCalls, 1)
})

test('an actual ticket write failure remains retryable and does not run optional work', async () => {
  let inserts = 0
  let workflowCalls = 0
  const submit = createTicketSubmission({
    save: async () => {
      inserts += 1
      if (inserts === 1) throw new Error('Database rejected the insert')
      return { id: 'retry-ticket' }
    },
    afterSave: async () => { workflowCalls += 1 },
  })

  await assert.rejects(submit({}), /Database rejected/)
  assert.equal(workflowCalls, 0)
  assert.equal((await submit({})).ticket.id, 'retry-ticket')
  assert.equal(inserts, 2)
  assert.equal(workflowCalls, 1)
})

test('a missing saved ticket identity cannot be presented as confirmed success', async () => {
  let workflowCalls = 0
  const submit = createTicketSubmission({
    save: async () => null,
    afterSave: async () => { workflowCalls += 1 },
  })

  await assert.rejects(submit({}), /could not be confirmed/)
  assert.equal(workflowCalls, 0)
})

test('a database-rejected reply keeps the exact draft and offers recovery without success', async () => {
  const draft = '  I still cannot send email.\nPlease help.  '
  const result = await submitSupportReply({
    draft,
    save: async (body) => {
      assert.equal(body, draft.trim())
      return { error: { message: 'row-level security rejected this write' } }
    },
  })

  assert.equal(result.sent, false)
  assert.equal(result.draft, draft)
  assert.match(result.error, /could not be sent/)
  assert.match(result.error, /try again/)
  assert.doesNotMatch(result.error, /row-level security/)
})

test('a reply transport failure preserves the draft and explains uncertain delivery', async () => {
  const draft = 'Here is the error I see.'
  const result = await submitSupportReply({
    draft,
    save: async () => { throw new TypeError('Connection lost') },
  })

  assert.equal(result.sent, false)
  assert.equal(result.draft, draft)
  assert.match(result.error, /could not confirm whether/)
  assert.match(result.error, /check the conversation before retrying/)
})

test('a reply draft is cleared only after the database acknowledges the write', async () => {
  const response = deferred()
  let wroteBody
  let completed = false
  const pending = submitSupportReply({
    draft: '  Thank you, this now works.  ',
    save: (body) => { wroteBody = body; return response.promise },
  }).then((result) => { completed = true; return result })

  await Promise.resolve()
  assert.equal(completed, false)
  assert.equal(wroteBody, 'Thank you, this now works.')
  response.resolve({ error: null })
  assert.deepEqual(await pending, { sent: true, draft: '', error: null })
})
