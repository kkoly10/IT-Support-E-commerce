import { createHash } from 'node:crypto'
import { id, json, SupportError, supportFailure, text } from '../support/contracts.js'
import { rpc } from '../support/store.js'

const ACTIONS = ['mark_waiting_on_client', 'mark_resolved', 'publish_existing_kb']
const terminal = (status) => ['resolved', 'closed'].includes(status)
const checked = (result) => { if (result.error) throw result.error; return result.data }

// A custom UUIDv8 binds the batch's durable request identity to one ticket.
// The action is deliberately excluded: reusing a key for different work must
// conflict with the saved payload instead of creating another status change.
export function batchTicketRequestId(requestId, ticketId) {
  const bytes = createHash('sha256').update(`kocre-ghost-batch-v1:${requestId}:${ticketId}`).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const value = bytes.toString('hex')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

function normalizeBatch(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !ACTIONS.includes(payload.action)) throw new SupportError('Choose a supported batch action.')
  if (!payload.requestId) throw new SupportError('Reload this page before trying the batch again. A durable request identifier is required.', 400, 'batch_request_id_required')
  const requestId = id(payload.requestId, 'Batch request identifier')
  if (!Array.isArray(payload.ticketIds) || !payload.ticketIds.length || payload.ticketIds.length > 50) throw new SupportError('Choose between 1 and 50 support requests.')
  const ticketIds = payload.ticketIds.map((value) => id(value, 'Ticket'))
  if (new Set(ticketIds).size !== ticketIds.length) throw new SupportError('Each support request may appear only once in a batch.')
  const resolutionNote = payload.action === 'mark_resolved'
    ? text(payload.resolutionNote, 'Resolution evidence for every selected request', 2000, 12) : null
  return { requestId, ticketIds, action: payload.action, resolutionNote }
}

async function changeStatus(service, actorId, ticketId, batch) {
  const saved = await rpc(service, 'support_ensure_conversation', { p_actor_id: actorId, p_ticket_id: ticketId })
  if (!saved.conversation?.id || !Number.isSafeInteger(saved.conversation.revision)) throw new SupportError('The current conversation could not be confirmed. Reload before continuing.', 503, 'support_unavailable')
  const requestId = batchTicketRequestId(batch.requestId, ticketId)
  const status = batch.action === 'mark_resolved' ? 'resolved' : 'waiting_on_client'
  const desired = { conversationId: saved.conversation.id, action: 'set_status', status, resolutionNote: batch.resolutionNote }
  const existing = checked(await service.from('support_requests').select('kind,payload,response')
    .eq('actor_id', actorId).eq('request_id', requestId).maybeSingle())
  let payload = { ...desired, expectedRevision: saved.conversation.revision }
  if (existing) {
    // On an uncertain HTTP retry, keep the ORIGINAL expected revision. A fresh
    // revision would turn an exact replay into a changed-payload conflict.
    if (existing.kind !== 'action' || Object.entries(desired).some(([key, value]) => existing.payload?.[key] !== value)) {
      throw new SupportError('This batch identifier was already used for a different action. Reload the saved results before starting a new batch.', 409, 'request_conflict')
    }
    payload = existing.payload
  }
  const result = await rpc(service, 'support_action', { p_actor_id: actorId, p_request_id: requestId, p_payload: payload })
  if (result.ticket?.id !== ticketId || result.ticket.status !== status || result.conversation?.id !== desired.conversationId) throw new SupportError('The status action could not be confirmed. Retry the same saved batch.', 503, 'support_unavailable')
  return { ok: true, ticketId, status, replayed: Boolean(existing) }
}

async function publishDraft(service, ticketId) {
  const ticket = checked(await service.from('tickets').select('id,status').eq('id', ticketId).maybeSingle())
  if (!ticket) throw new SupportError('This support request could not be found.', 404, 'not_found')
  if (!terminal(ticket.status)) throw new SupportError('Knowledge can only be published from a resolved or closed support request.', 409, 'terminal_ticket_required')
  const draft = checked(await service.from('kb_sop_drafts').select('*').eq('ticket_id', ticketId)
    .order('created_at', { ascending: false }).limit(1).maybeSingle())
  if (!draft) throw new SupportError('No knowledge draft was found for this request.', 409, 'knowledge_draft_required')
  if (!['title', 'short_summary', 'problem', 'reusable_fix_guidance'].every((key) => typeof draft[key] === 'string' && draft[key].trim()) ||
      !Array.isArray(draft.steps_taken) || !draft.steps_taken.length || !draft.steps_taken.every((step) => typeof step === 'string' && step.trim())) {
    throw new SupportError('Review the knowledge draft and its completed steps before publishing.', 409, 'knowledge_evidence_required')
  }
  const payload = {
    title: draft.title, summary: draft.short_summary, problem: draft.problem, likely_cause: draft.likely_cause,
    steps_taken: draft.steps_taken, reusable_fix_guidance: draft.reusable_fix_guidance,
    future_prevention_note: draft.future_prevention_note, source_ticket_id: ticketId, source_draft_id: draft.id,
    status: 'published', published_at: new Date().toISOString(),
  }
  const existing = checked(await service.from('kb_articles').select('id').eq('source_draft_id', draft.id).maybeSingle())
  let articleId = existing?.id
  if (articleId) checked(await service.from('kb_articles').update(payload).eq('id', articleId))
  else {
    const base = draft.title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'kb-article'
    const article = checked(await service.from('kb_articles').insert({ ...payload, slug: `${base}-${draft.id}` }).select('id').single())
    if (!article?.id) throw new SupportError('The published article could not be confirmed. Review existing knowledge before retrying.', 503, 'knowledge_publication_unconfirmed')
    articleId = article.id
  }
  const updated = await service.from('kb_sop_drafts').update({ status: 'published' }).eq('id', draft.id)
  if (updated.error) throw new SupportError('The article was published, but its draft status could not be confirmed. Review the existing article before retrying.', 503, 'knowledge_publication_partial')
  return { ok: true, ticketId, articleId, mode: existing ? 'updated' : 'created' }
}

export function createGhostBatchHandler({ requireAdmin, logger = console }) {
  return async function POST(request) {
    try {
      const origin = request.headers.get('origin')
      if (origin && origin !== new URL(request.url).origin) throw new SupportError('This request must come from this website.', 403, 'forbidden')
      const auth = await requireAdmin()
      if (auth.error) return json({ error: auth.error }, auth.status)
      let payload
      try { const raw = await request.text(); if (raw.length > 20000) throw new Error(); payload = JSON.parse(raw) } catch { throw new SupportError('This batch request could not be read. Keep the saved request and retry.') }
      const batch = normalizeBatch(payload)
      const results = []
      for (const ticketId of batch.ticketIds) {
        try {
          results.push(batch.action === 'publish_existing_kb'
            ? await publishDraft(auth.service, ticketId)
            : await changeStatus(auth.service, auth.user.id, ticketId, batch))
        } catch (error) {
          const safe = supportFailure(error)
          if (safe.status >= 500) logger.error?.('ghost_batch_item_failed', { ticketId, code: safe.code })
          results.push({ ticketId, ok: false, reason: safe.message, code: safe.code, retryable: safe.status >= 500 })
        }
      }
      const updatedCount = results.filter((result) => result.ok).length
      const failedCount = results.length - updatedCount
      return json({
        success: failedCount === 0, action: batch.action, requestId: batch.requestId, updatedCount, failedCount, results,
        message: batch.action === 'publish_existing_kb'
          ? `${updatedCount} knowledge article(s) published or updated.${failedCount ? ` ${failedCount} request(s) need review.` : ''}`
          : `${updatedCount} status action(s) recorded.${failedCount ? ` ${failedCount} request(s) need review.` : ''}`,
      })
    } catch (error) {
      const safe = supportFailure(error)
      if (safe.status >= 500) logger.error?.('ghost_batch_failed', { code: safe.code })
      return json({ error: safe.message, code: safe.code }, safe.status)
    }
  }
}
