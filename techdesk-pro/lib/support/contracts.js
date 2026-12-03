export class SupportError extends Error {
  constructor(message, status = 400, code = 'support_request_invalid') {
    super(message)
    this.name = 'SupportError'
    this.status = status
    this.code = code
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const CATEGORIES = ['it_support', 'ecommerce', 'integration', 'document_processing', 'helpdesk', 'accounts_access', 'email_collaboration', 'microsoft_365', 'google_workspace', 'saas_admin', 'portal_account', 'billing_scope', 'device_guidance', 'other']
export const PRIORITIES = ['low', 'medium', 'high', 'urgent']
export const CUSTOMER_ACTIONS = ['request_support', 'request_human', 'still_broken', 'confirm_working', 'retry_assistant']
export const STAFF_ACTIONS = ['takeover', 'return_to_ai', 'set_status', 'set_priority']
export const TICKET_STATES = ['open', 'in_progress', 'waiting_on_client', 'waiting_client', 'waiting_vendor', 'resolved', 'closed']

// These intentional state conflicts use PT409 rather than PostgreSQL's
// retryable serialization code. Keep the allowlist exact: an unrelated
// provider error must not silently become a control/authority transition.
const BUSINESS_CONFLICT_MESSAGES = new Set([
  'support_revision_conflict', 'support_human_owned', 'support_stale_lease',
  'support_target_immutable', 'support_request_incomplete',
  'support_operation_terminal', 'support_operation_already_dispatched',
  'support_uncertain_effect_requires_reconciliation', 'support_reconciliation_terminal_conflict',
])
export function isSupportBusinessConflict(error) {
  return error?.code === 'PT409' && BUSINESS_CONFLICT_MESSAGES.has(error?.message)
}

export function isStaff(profile) { return profile?.role === 'admin' || profile?.role === 'super_admin' }
export function id(value, label, optional = false) {
  if (optional && (value === null || value === undefined || value === '')) return null
  if (typeof value !== 'string' || !UUID.test(value)) throw new SupportError(`${label} is invalid.`)
  return value.toLowerCase()
}
export function text(value, label, max, min = 1) {
  if (typeof value !== 'string' || value.includes('\u0000') || value.length > max || value.trim().length < min) {
    throw new SupportError(`${label} must contain ${min.toLocaleString()}–${max.toLocaleString()} characters.`)
  }
  return value.trim()
}
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SupportError('A valid request is required.')
  return value
}
function choice(value, options, label, fallback) {
  const v = value ?? fallback
  if (!options.includes(v)) throw new SupportError(`${label} is invalid.`)
  return v
}

// A direct stop/human request changes control during intake, before an AI call
// or queued worker can interpret it. It grants no new execution permission.
export function requestsHuman(message) {
  return /^(?:please\s+)?(?:stop|pause|wait|hold off|cancel (?:that|this))(?:\s+(?:now|that|this|everything|the work|the changes))?[.!?]*$/i.test(message.trim()) ||
    /\b(?:do not|don't)\s+(?:touch|access|change|modify)\s+(?:this|the|my)\s+(?:computer|device|settings)\b/i.test(message) ||
    /\b(?:i (?:want|need)|get me)\s+(?:a|an)\s+(?:human|person|technician|agent)\b/i.test(message) ||
    /\b(?:talk|speak|connect|transfer|escalate)\s+(?:me\s+)?(?:this\s+)?(?:to|with)\s+(?:a\s+|an\s+)?(?:human|person|technician|agent)\b/i.test(message) ||
    /\b(?:stop|pause|cancel)\s+(?:all\s+|the\s+|any\s+)?(?:ai|automatic|automated|remote)\s*(?:work|actions|changes|repairs)?\b/i.test(message) ||
    /\b(?:do not|don't)\s+(?:make|perform|run)\s+(?:any\s+)?(?:changes|commands|repairs)\b/i.test(message)
}

export function normalizeMessage(payload, profile) {
  const p = object(payload)
  const message = text(p.message, 'Your message', 4000)
  if (!isStaff(profile) && p.internalNote === true) throw new SupportError('Internal notes are available only to Kocre staff.', 403, 'forbidden')
  if (p.internalNote !== undefined && typeof p.internalNote !== 'boolean') throw new SupportError('Internal note selection is invalid.')
  let requestedAction = p.requestedAction ?? null
  if (requestedAction !== null && !['request_support', 'request_human'].includes(requestedAction)) throw new SupportError('This message action is invalid.')
  if (!isStaff(profile) && requestsHuman(message)) requestedAction = 'request_human'
  return {
    requestId: id(p.clientMessageId, 'Message identifier'),
    payload: {
      conversationId: id(p.conversationId, 'Conversation', true), ticketId: id(p.ticketId, 'Ticket', true),
      message, requestedAction, deviceId: id(p.deviceId, 'Device', true),
      internalNote: isStaff(profile) && p.internalNote === true,
    },
  }
}

export function normalizeTicket(payload) {
  const p = object(payload)
  return {
    requestId: id(p.requestId, 'Request identifier'),
    payload: {
      title: text(p.title, 'Title', 200, 3), description: text(p.description, 'Description', 8000, 3),
      category: choice(p.category, CATEGORIES, 'Category', 'helpdesk'),
      priority: choice(p.priority, PRIORITIES, 'Priority', 'medium'),
      platform: p.platform ? text(p.platform, 'Platform', 200) : null,
      deviceId: id(p.deviceId, 'Device', true),
    },
  }
}

export function normalizeAction(payload, conversationId, profile) {
  const p = object(payload)
  const action = choice(p.action, [...CUSTOMER_ACTIONS, ...STAFF_ACTIONS], 'Action')
  if (STAFF_ACTIONS.includes(action) && !isStaff(profile)) throw new SupportError('This action requires Kocre staff access.', 403, 'forbidden')
  if (action === 'confirm_working' && isStaff(profile)) throw new SupportError('Record the verified resolution using the staff status action.', 403, 'staff_resolution_evidence_required')
  if (p.expectedRevision !== undefined && p.expectedRevision !== null && (!Number.isSafeInteger(p.expectedRevision) || p.expectedRevision < 0)) throw new SupportError('Reload the latest conversation before continuing.', 409, 'revision_conflict')
  const normalized = { conversationId: id(conversationId, 'Conversation'), action, expectedRevision: p.expectedRevision ?? null }
  if (action === 'set_status') {
    normalized.status = choice(p.status, TICKET_STATES, 'Ticket status')
    normalized.resolutionNote = p.resolutionNote ? text(p.resolutionNote, 'Resolution note', 2000, 12) : null
    if (['resolved', 'closed'].includes(normalized.status) && !normalized.resolutionNote) throw new SupportError('Record how the outcome was verified before resolving or closing this request.')
  }
  if (action === 'set_priority') normalized.priority = choice(p.priority, PRIORITIES, 'Priority')
  return { requestId: id(p.requestId, 'Request identifier'), payload: normalized }
}

export function supportFailure(error) {
  if (error instanceof SupportError) return error
  const code = error?.code
  const message = String(error?.message || '')
  if (code === '42501' || /support_forbidden|actor_not_authorized|forbidden/i.test(message)) return new SupportError('This conversation is not available to your account.', 403, 'forbidden')
  if (/not_found|not found/i.test(message)) return new SupportError('This conversation could not be found.', 404, 'not_found')
  if (/rate_limit|too many/i.test(message)) return new SupportError('Your recent requests are saved. Please wait a moment before sending another.', 429, 'rate_limited')
  if (isSupportBusinessConflict(error) || code === '23505' || /idempotency|request_conflict|replay|revision|stale|lease|fence/i.test(message)) return new SupportError('This request changed while it was being processed. Reload the conversation to see the saved result.', 409, 'request_conflict')
  if (code === '22023' || code === '23514') return new SupportError('This request is not valid for the current conversation.', 400, 'support_request_invalid')
  return new SupportError('Your request could not be confirmed. Keep your draft and retry with the same message identifier.', 503, 'support_unavailable')
}

export function json(body, status = 200) { return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } }) }
