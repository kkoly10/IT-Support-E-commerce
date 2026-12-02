import { SupportError, id, isStaff, json, normalizeAction, normalizeMessage, normalizeTicket, supportFailure } from './contracts.js'
import { conversationSnapshot, listConversations, projectSnapshot, rpc } from './store.js'

export function createSupportHandlers({ requireUser, scheduleWork = () => {}, logger = console }) {
  async function handle(request, operation, resourceId) {
    try {
      const writing = ['message', 'ticket', 'action'].includes(operation)
      if (writing) {
        const origin = request.headers.get('origin')
        if (origin && origin !== new URL(request.url).origin) throw new SupportError('This request must come from this website.', 403, 'forbidden')
        const bytes = Number(request.headers.get('content-length') || 0)
        if (bytes > 20000) throw new SupportError('This request is too large.', 413)
      }
      const auth = await requireUser()
      if (auth.error) return json({ error: auth.error }, auth.status)
      if (!auth.user?.id || auth.profile?.id !== auth.user.id || !auth.profile.organization_id || (!isStaff(auth.profile) && auth.profile.role !== 'client')) throw new SupportError('A verified workspace membership is required.', 403, 'forbidden')
      if (!auth.user.email_confirmed_at) throw new SupportError('Confirm your email before contacting support.', 403, 'email_unconfirmed')
      const { service, profile, user } = auth
      if (operation === 'list') return json(await listConversations(service, profile))
      if (operation === 'read') return json(await conversationSnapshot(service, resourceId, profile, { before: new URL(request.url).searchParams.get('before') }))
      if (operation === 'readTicket') {
        const saved = await rpc(service, 'support_ensure_conversation', { p_actor_id: user.id, p_ticket_id: id(resourceId, 'Ticket') })
        return json(await conversationSnapshot(service, saved.conversation.id, profile, { before: new URL(request.url).searchParams.get('before') }))
      }
      let payload
      try { const raw = await request.text(); if (raw.length > 20000) throw new Error(); payload = JSON.parse(raw) } catch { throw new SupportError('This request could not be read. Keep your draft and try again.') }
      const normalized = operation === 'message' ? normalizeMessage(payload, profile)
        : operation === 'ticket' ? normalizeTicket(payload) : normalizeAction(payload, resourceId, profile)
      const functionName = { message: 'support_submit_message', ticket: 'support_create_ticket', action: 'support_action' }[operation]
      const saved = await rpc(service, functionName, { p_actor_id: user.id, p_request_id: normalized.requestId, p_payload: normalized.payload })
      const result = projectSnapshot(saved)
      if (saved.work && ['queued', 'running'].includes(saved.work.state)) {
        // Persistence already committed. A missed nudge is recovered by the
        // scheduled drain; it never turns delivery into a client-side failure.
        try { scheduleWork({ conversationId: saved.conversation.id }) } catch { logger.error?.('support_nudge_failed', { code: 'schedule_failed' }) }
      }
      return json(result)
    } catch (error) {
      const safe = supportFailure(error)
      if (safe.status >= 500) logger.error?.('support_request_failed', { code: error?.code || 'unknown' })
      return json({ error: safe.message, code: safe.code }, safe.status)
    }
  }
  return {
    message: (r) => handle(r, 'message'), ticket: (r) => handle(r, 'ticket'),
    action: (r, id) => handle(r, 'action', id), list: (r) => handle(r, 'list'),
    read: (r, id) => handle(r, 'read', id), readTicket: (r, id) => handle(r, 'readTicket', id),
  }
}
