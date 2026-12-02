import { id, isStaff, json, SupportError, supportFailure } from './contracts.js'
import { rpc } from './store.js'

// Compatibility for a cached pre-conversation ticket form. The database's
// ticket trigger and this call share one durable trigger key; no child HTTP
// model calls or browser-supplied assistant state are involved.
export function createLegacyPostCreateHandler({ requireUser, scheduleWork = () => {}, logger = console }) {
  return async function POST(request) {
    try {
      const origin = request.headers.get('origin')
      if (origin && origin !== new URL(request.url).origin) throw new SupportError('This request must come from this website.', 403, 'forbidden')
      const auth = await requireUser()
      if (auth.error) return json({ error: auth.error }, auth.status)
      if (!auth.user?.email_confirmed_at || auth.profile?.id !== auth.user.id || (!isStaff(auth.profile) && auth.profile?.role !== 'client')) throw new SupportError('A verified workspace membership is required.', 403, 'forbidden')
      let payload
      try { const raw = await request.text(); if (raw.length > 1000) throw new Error(); payload = JSON.parse(raw) } catch { throw new SupportError('Invalid ticket request.') }
      const ticketId = id(payload?.ticketId, 'Ticket')
      const saved = await rpc(auth.service, 'support_enqueue_ticket', { p_actor_id: auth.user.id, p_ticket_id: ticketId })
      const queued = ['queued', 'running'].includes(saved.work?.state)
      if (queued) { try { scheduleWork({ conversationId: saved.conversation.id }) } catch { logger.error?.('support_nudge_failed', { code: 'schedule_failed' }) } }
      return json({ success: true, ticketSaved: true, queued, conversationId: saved.conversation.id, ticketId, autoResolve: { resolved: false, suggested: false } })
    } catch (error) {
      const safe = supportFailure(error)
      if (safe.status >= 500) logger.error?.('support_legacy_failed', { code: error?.code || 'queue_unavailable' })
      return json({ success: false, error: safe.message, code: safe.code }, safe.status)
    }
  }
}
