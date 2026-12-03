// Browser delivery helpers. A message receipt and an assistant/job outcome are
// deliberately separate: delayed processing must never resend a saved message.
const memory = new Map()

export function supportStorage() {
  try { return window.localStorage } catch { return null }
}

export function readSupportState(storage, key) {
  try {
    const value = storage?.getItem(key)
    if (value) return JSON.parse(value)
  } catch { /* Storage can be unavailable in a private/restricted browser. */ }
  return memory.get(key) || null
}

export function writeSupportState(storage, key, value) {
  if (value == null) {
    memory.delete(key)
    try { storage?.removeItem(key) } catch {}
  } else {
    memory.set(key, value)
    try { storage?.setItem(key, JSON.stringify(value)) } catch {}
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}

function commandIdentity(payload, idField) {
  const copy = { ...payload }
  delete copy[idField]
  // An uncertain retry must use its ORIGINAL revision. A fresh GET may have
  // advanced it, but changing the payload would break server idempotency.
  delete copy.expectedRevision
  return JSON.stringify(canonical(copy))
}

export class SupportDeliveryError extends Error {
  constructor(message, { status = 0, uncertain = false } = {}) {
    super(message)
    this.name = 'SupportDeliveryError'
    this.status = status
    this.uncertain = uncertain
  }
}

export async function supportRequest(path, { method = 'GET', body, signal, fetchImpl = fetch } = {}) {
  let response
  try {
    response = await fetchImpl(path, {
      method, cache: 'no-store', signal,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
  } catch {
    throw new SupportDeliveryError(method === 'GET'
      ? 'We could not load the latest updates. Check your connection and retry.'
      : 'Delivery has not been confirmed. Retry this saved submission safely; it will not be sent twice.', { uncertain: method !== 'GET' })
  }
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    throw new SupportDeliveryError(data?.error || 'The request could not be completed. Please retry.', {
      status: response.status, uncertain: response.status >= 500 || response.status === 408,
    })
  }
  if (!data || typeof data !== 'object') throw new SupportDeliveryError('The server response could not be confirmed. Please retry.', { uncertain: method !== 'GET' })
  return data
}

export async function submitSupportCommand({ storage, key, path, payload, idField = 'requestId', uuid = () => crypto.randomUUID(), fetchImpl, signal, validateReceipt = () => true, isAcceptedReceipt = data => data.accepted === true, retainAfterReceipt = () => false }) {
  let pending = readSupportState(storage, key)
  const identity = commandIdentity(payload, idField)
  if (pending && (pending.path !== path || pending.identity !== identity)) {
    throw new SupportDeliveryError('A previous submission is still unconfirmed. Retry the saved submission before changing it.', { uncertain: true })
  }
  if (!pending) {
    pending = { path, identity, payload: { ...payload, [idField]: payload[idField] || uuid() } }
    writeSupportState(storage, key, pending)
  }
  try {
    const data = await supportRequest(path, { method: 'POST', body: pending.payload, fetchImpl, signal })
    if (!isAcceptedReceipt(data) || !validateReceipt(data, pending.payload)) throw new SupportDeliveryError('Delivery has not been confirmed. Retry the saved submission safely.', { uncertain: true })
    if (!retainAfterReceipt(data)) writeSupportState(storage, key, null)
    return data
  } catch (error) {
    // These explicit rejections did not accept this command. Keep uncertain
    // transport/server outcomes for an exact replay, including across reloads.
    if ([400, 401, 403, 404, 409, 422].includes(error.status)) writeSupportState(storage, key, null)
    throw error
  }
}

// A batch receipt may contain both saved actions and retryable failures. Keep
// its original ticket selection and UUID until every outcome is known.
export function submitSupportBatch(options) {
  return submitSupportCommand({
    ...options, path: '/api/ai/ghost-batch-action',
    isAcceptedReceipt: data => typeof data.success === 'boolean' && Array.isArray(data.results),
    validateReceipt: (data, payload) => data.requestId === payload.requestId &&
      data.results.length === payload.ticketIds.length &&
      new Set(data.results.map(item => item.ticketId)).size === payload.ticketIds.length &&
      data.results.every(item => payload.ticketIds.includes(item.ticketId) && typeof item.ok === 'boolean') &&
      data.failedCount === data.results.filter(item => !item.ok).length,
    retainAfterReceipt: data => data.results.some(item => !item.ok && item.retryable !== false),
  })
}

export function mergeSupportMessages(current = [], incoming = []) {
  const byId = new Map()
  for (const message of [...current, ...incoming]) {
    if (message?.id) byId.set(message.id, { ...byId.get(message.id), ...message })
  }
  return [...byId.values()].sort((a, b) => {
    const dateDifference = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)
    // One transaction can timestamp a customer's message and its receipt
    // identically. Show the authored message before that system receipt.
    const receiptDifference = Number(a.senderType === 'system') - Number(b.senderType === 'system')
    return dateDifference || receiptDifference || a.id.localeCompare(b.id)
  })
}

export function acknowledgedPendingMessage(pending, messages = []) {
  const id = pending?.payload?.clientMessageId
  return Boolean(id && messages.some(message => message.clientMessageId === id && !message.isInternalNote))
}

export function mergeSupportSnapshot(previous, incoming, { older = false, preserveCursor = false } = {}) {
  if (older) return { ...previous, nextBefore: incoming.nextBefore ?? null }
  if (previous?.conversation?.id === incoming.conversation?.id &&
      previous.conversation.revision > incoming.conversation.revision) return previous
  const next = { ...previous, ...incoming }
  if (preserveCursor && previous) next.nextBefore = previous.nextBefore
  if (previous?.work?.updatedAt && incoming.work?.updatedAt &&
      Date.parse(previous.work.updatedAt) > Date.parse(incoming.work.updatedAt)) next.work = previous.work
  return next
}

export function conversationPresentation({ conversation, ticket } = {}) {
  const status = ticket?.status
  return {
    title: ticket?.title?.trim() || conversation?.title?.trim() || null,
    statusLabel: status === 'resolved' ? 'Resolved' : status === 'closed' ? 'Closed'
      : conversation?.controlMode === 'human' ? 'With Kocre support'
      : status?.replaceAll('_', ' ') || 'Conversation',
  }
}

export function workPresentation(snapshot) {
  const ticketStatus = snapshot?.ticket?.status
  // Customer completion follows the authoritative ticket. A previous job can
  // remain human-owned in the audit history after the customer confirms a fix.
  if (ticketStatus === 'resolved' || ticketStatus === 'closed') {
    return {
      label: ticketStatus === 'resolved' ? 'Resolved' : 'Closed',
      summary: `This request is ${ticketStatus}. If the issue is still happening, choose Still broken to reopen this same request.`,
    }
  }
  const work = snapshot?.work
  const labels = {
    queued: 'Queued', pending: 'Queued', running: 'In progress', processing: 'In progress',
    retry_wait: 'Retrying', retrying: 'Retrying', waiting_on_client: 'Waiting for you', waiting_client: 'Waiting for you',
    waiting_for_approval: 'Approval needed', awaiting_approval: 'Approval needed',
    waiting_customer: 'Waiting for you', waiting_device: 'Waiting for the device', human_owned: 'With Kocre support',
    human: 'With Kocre support', escalated: 'With Kocre support', failed: 'Needs attention',
    completed: 'Completed', succeeded: 'Completed', cancelled: 'Paused', blocked: 'Needs attention',
    uncertain: 'Checking the outcome', reconciling: 'Checking the outcome',
  }
  return {
    label: snapshot?.conversation?.controlMode === 'human' ? 'With Kocre support' : labels[work?.state] || 'Conversation saved',
    summary: work?.customerSummary || (snapshot?.conversation?.controlMode === 'human'
      ? 'Kocre support is handling this conversation.' : 'Your conversation is saved. You can return to it anytime.'),
  }
}
