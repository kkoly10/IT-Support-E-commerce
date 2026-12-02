import { SupportError, id, isStaff } from './contracts.js'

export async function rpc(service, name, args) {
  const { data, error } = await service.rpc(name, args)
  if (error) throw error
  if (data === null || data === undefined) throw new SupportError('The saved result could not be confirmed.', 503, 'support_unavailable')
  return data
}
function checked(result) { if (result.error) throw result.error; return result.data }

export function projectMessage(row) {
  if (!row) return null
  return {
    id: row.id, clientMessageId: row.client_request_id || row.request_id || null,
    senderType: row.sender_type, senderId: row.sender_id || null, body: row.body,
    createdAt: row.created_at, isInternalNote: row.is_internal_note === true,
    aiGenerated: row.ai_generated === true,
  }
}
export function projectConversation(row) {
  if (!row) return null
  return {
    id: row.id, title: row.title, ticketId: row.ticket_id || null,
    controlMode: row.control_mode, revision: row.revision,
    deviceId: row.selected_device_id || null, createdAt: row.created_at, updatedAt: row.updated_at,
    supportStartedAt: row.support_started_at || null,
  }
}
export function projectTicket(row) {
  if (!row) return null
  return { id: row.id, ticketNumber: row.ticket_number, title: row.title, status: row.status, priority: row.priority, category: row.category, assignedTo: row.assigned_to || null }
}
const STATE_SUMMARIES = {
  queued: 'Your message is saved and waiting to be processed.',
  running: 'Kocre is working on this request.',
  waiting_customer: 'Your reply is needed to continue.',
  waiting_device: 'Work is waiting for the authorized device or its result.',
  human_owned: 'This request is in the Kocre human support queue.',
  succeeded: 'The latest work has been recorded in this conversation.',
  failed: 'Your message is saved. Automatic processing needs attention.',
  cancelled: 'Automatic work has stopped. See the conversation for the next step.',
}
export function projectWork(row, conversation) {
  if (conversation?.control_mode === 'human') return { state: 'human_owned', phase: 'handoff', customerSummary: STATE_SUMMARIES.human_owned }
  if (!row) return null
  return {
    state: row.state, phase: row.phase || 'intake',
    customerSummary: typeof row.result?.customerSummary === 'string' ? row.result.customerSummary.slice(0, 2000) : typeof row.customer_summary === 'string' ? row.customer_summary : STATE_SUMMARIES[row.state] || 'Your request is saved.',
    updatedAt: row.updated_at,
  }
}
export function projectSnapshot(raw) {
  return {
    accepted: true,
    conversation: projectConversation(raw.conversation), ticket: projectTicket(raw.ticket),
    work: projectWork(raw.work, raw.conversation),
    ...(raw.acceptedMessage ? { acceptedMessage: projectMessage(raw.acceptedMessage) } : {}),
  }
}
export function availableActions(conversation, ticket, work, profile) {
  const actions = []
  if (!ticket) actions.push('request_support')
  if (conversation.control_mode !== 'human') actions.push('request_human')
  if (ticket) actions.push(...(['resolved', 'closed'].includes(ticket.status) ? ['still_broken'] : isStaff(profile) ? [] : ['confirm_working']))
  if (work?.state === 'failed' && conversation.control_mode === 'ai') actions.push('retry_assistant')
  if (isStaff(profile)) actions.push(conversation.control_mode === 'human' ? 'return_to_ai' : 'takeover', ...(ticket ? ['set_status', 'set_priority'] : []))
  return actions
}

export async function requireConversation(service, conversationId, profile) {
  const conversation = checked(await service.from('support_conversations').select('*').eq('id', id(conversationId, 'Conversation')).maybeSingle())
  // Use the same not-found response for absent and foreign IDs.
  if (!conversation || (!isStaff(profile) && conversation.organization_id !== profile.organization_id)) throw new SupportError('This conversation could not be found.', 404, 'not_found')
  return conversation
}

export function encodeCursor(message) { return Buffer.from(JSON.stringify([message.created_at, message.id])).toString('base64url') }
export function decodeCursor(value) {
  if (!value) return null
  try {
    if (value.length > 200) throw new Error()
    const parts = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!Array.isArray(parts) || parts.length !== 2 || typeof parts[0] !== 'string' || !Number.isFinite(Date.parse(parts[0]))) throw new Error()
    return { createdAt: new Date(parts[0]).toISOString(), id: id(parts[1], 'Message cursor') }
  } catch { throw new SupportError('The conversation history cursor is invalid.') }
}

export async function conversationSnapshot(service, conversationId, profile, { before } = {}) {
  const conversation = await requireConversation(service, conversationId, profile)
  const cursor = decodeCursor(before)
  let messagesQuery = service.from('ticket_messages')
    .select('id, client_request_id, sender_type, sender_id, body, created_at, is_internal_note, ai_generated')
    .eq('conversation_id', conversation.id)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(101)
  if (!isStaff(profile)) messagesQuery = messagesQuery.eq('is_internal_note', false)
  if (cursor) messagesQuery = messagesQuery.or(`created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`)
  const [messagesResult, ticketResult, jobResult, devicesResult] = await Promise.all([
    messagesQuery,
    conversation.ticket_id ? service.from('tickets').select('id,ticket_number,title,status,priority,category,assigned_to').eq('id', conversation.ticket_id).maybeSingle() : Promise.resolve({ data: null }),
    service.from('technician_jobs').select('id,state,phase,result,updated_at').eq('conversation_id', conversation.id).order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1),
    service.from('devices').select('id,name,hostname,support_status,last_seen_at').eq('organization_id', conversation.organization_id).order('name').limit(100),
  ])
  const rows = checked(messagesResult) || []
  const ticket = checked(ticketResult)
  const work = (checked(jobResult) || [])[0] || null
  const devices = checked(devicesResult) || []
  const page = rows.slice(0, 100)
  return {
    ...projectSnapshot({ conversation, ticket, work }),
    messages: page.toReversed().map(projectMessage),
    devices: devices.map((d) => ({ id: d.id, name: d.name, hostname: d.hostname, supportStatus: d.support_status, lastSeenAt: d.last_seen_at })),
    availableActions: availableActions(conversation, ticket, work, profile),
    nextBefore: rows.length > 100 ? encodeCursor(page.at(-1)) : null,
  }
}

export async function listConversations(service, profile) {
  // Customers see their workspace; staff can open another workspace through a
  // ticket link. The general history list never dumps every customer's chats.
  const conversations = checked(await service.from('support_conversations').select('*')
    .eq('organization_id', profile.organization_id).order('updated_at', { ascending: false }).limit(50)) || []
  if (!conversations.length) return { conversations: [] }
  const ticketIds = conversations.map((c) => c.ticket_id).filter(Boolean)
  const [ticketResult, jobsResult] = await Promise.all([
    ticketIds.length ? service.from('tickets').select('id,ticket_number,title,status,priority,category,assigned_to').in('id', ticketIds) : Promise.resolve({ data: [] }),
    service.from('technician_jobs').select('id,conversation_id,state,phase,result,updated_at,created_at').in('conversation_id', conversations.map((c) => c.id)).order('created_at', { ascending: false }).limit(500),
  ])
  const tickets = new Map((checked(ticketResult) || []).map((t) => [t.id, t]))
  const jobs = new Map()
  for (const job of checked(jobsResult) || []) if (!jobs.has(job.conversation_id)) jobs.set(job.conversation_id, job)
  return { conversations: conversations.map((c) => ({ ...projectConversation(c), ticket: projectTicket(tickets.get(c.ticket_id)), work: projectWork(jobs.get(c.id), c) })) }
}
