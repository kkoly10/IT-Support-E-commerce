import { SupportError } from './contracts.js'

function data(result) { if (result.error) throw result.error; return result.data }

export async function loadWorkerContext(service, job) {
  const conversation = data(await service.from('support_conversations').select('*').eq('id', job.conversation_id).maybeSingle())
  if (!conversation || conversation.organization_id !== job.organization_id) throw new SupportError('The job context no longer exists.', 409, 'job_context_changed')
  const [orgResult, ticketResult, sourceResult, bindingsResult, devicesResult, ordersResult] = await Promise.all([
    service.from('organizations').select('id,name,client_status,support_ready,plan,agreement_status,payment_status,onboarding_status,is_internal_test').eq('id', job.organization_id).maybeSingle(),
    conversation.ticket_id ? service.from('tickets').select('id,organization_id,ticket_number,title,description,status,category,priority,created_by,created_at,resolved_at,assigned_to').eq('id', conversation.ticket_id).maybeSingle() : Promise.resolve({ data: null }),
    job.source_message_id ? service.from('ticket_messages').select('id,conversation_id,sender_type,sender_id,body,created_at,is_internal_note,source_kind').eq('id', job.source_message_id).maybeSingle() : Promise.resolve({ data: null }),
    service.from('support_device_bindings').select('*').eq('organization_id', job.organization_id).is('revoked_at', null),
    service.from('devices').select('id,name,hostname,support_status').eq('organization_id', job.organization_id).limit(100),
    service.from('service_orders').select('id,status,service_key,scope_summary,exclusions,activated_at,agreement_verified_at,payment_verified_at').eq('organization_id', job.organization_id).order('offered_at', { ascending: false }).limit(20),
  ])
  const organization = data(orgResult)
  const ticket = data(ticketResult)
  const source = data(sourceResult)
  const bindings = data(bindingsResult) || []
  const devices = data(devicesResult) || []
  const orders = data(ordersResult) || []
  if (!organization || ticket && ticket.organization_id !== organization.id || source && (source.conversation_id !== conversation.id || source.is_internal_note === true)) throw new SupportError('The job context changed.', 409, 'job_context_changed')
  let historyQuery = service.from('ticket_messages').select('id,sender_type,body,created_at,source_kind')
    .eq('conversation_id', conversation.id).eq('is_internal_note', false)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(30)
  if (source) historyQuery = historyQuery.lte('created_at', source.created_at)
  const history = (data(await historyQuery) || []).toReversed()
  const effectiveSource = source || history.toReversed().find((message) => message.sender_type === 'client') || null
  const triggerAction = job.checkpoint?.triggerAction || null
  const requestText = ['still_broken', 'return_to_ai', 'request_support'].includes(triggerAction)
    ? ticket?.description || effectiveSource?.body || '' : effectiveSource?.body || ticket?.description || ''
  return { job, conversation, organization, ticket, source: effectiveSource, triggerAction, requestText, bindings, devices, orders, history }
}

export function bindingEligibility(binding, context, now = Date.now()) {
  if (binding.organization_id !== context.organization.id || !context.devices.some((d) => d.id === binding.device_id)) return { allowed: false, code: 'target_unverified' }
  if (binding.revoked_at || !Number.isFinite(Date.parse(binding.expires_at)) || Date.parse(binding.expires_at) <= now) return { allowed: false, code: 'scope_expired' }
  if (['paused', 'former'].includes(context.organization.client_status)) return { allowed: false, code: 'service_paused' }
  if (!binding.approved_by || typeof binding.scope_evidence !== 'string' || binding.scope_evidence.trim().length < 12) return { allowed: false, code: 'scope_unverified' }
  if (binding.scope_kind === 'operator') {
    if (binding.provider_kind === 'integration' && context.organization.is_internal_test !== true) return { allowed: false, code: 'scope_unverified' }
    return { allowed: true, basis: 'explicit_operator_scope' }
  }
  if (binding.scope_kind !== 'service_order') return { allowed: false, code: 'scope_unverified' }
  const order = context.orders.find((entry) => entry.id === binding.service_order_id)
  if (!order || order.status !== 'active' || context.organization.client_status !== 'active' || context.organization.support_ready !== true) return { allowed: false, code: 'activation_review' }
  return { allowed: true, basis: 'active_service_order' }
}

export function eligibleBindings(context, now = Date.now()) {
  return context.bindings.filter((binding) => bindingEligibility(binding, context, now).allowed)
}

export function modelContext(context, now = Date.now()) {
  const bindings = eligibleBindings(context, now)
  return {
    account: {
      company: context.organization.name, clientStatus: context.organization.client_status || 'unknown',
      supportReady: context.organization.support_ready ?? null, plan: context.organization.plan || 'not recorded',
      agreementStatus: context.organization.agreement_status, paymentStatus: context.organization.payment_status,
      onboardingStatus: context.organization.onboarding_status,
      orders: context.orders.map((order) => ({ status: order.status, service: order.service_key, scope: order.scope_summary, exclusions: order.exclusions })),
    },
    conversation: { title: context.conversation.title, controlMode: context.conversation.control_mode, selectedDeviceId: context.conversation.selected_device_id || null },
    ticket: context.ticket ? { number: context.ticket.ticket_number, title: context.ticket.title, status: context.ticket.status, category: context.ticket.category } : null,
    devices: context.devices.map((device) => ({ id: device.id, name: device.name, hostname: device.hostname })),
    qualifiedWork: bindings.map((binding) => ({
      deviceId: binding.device_id,
      runbooks: binding.approved_runbooks.map((id) => ({ id, description: id === 'health_diagnostics'
        ? 'Read current system health and system inventory. This diagnoses; it does not repair or verify the customer issue is resolved.'
        : id === 'managed_file_restore' ? 'Restore one exact operator-approved managed configuration to its recorded content and verify the file bytes independently. Use only for a request to restore that managed configuration; it does not repair arbitrary applications.' : 'Not supported.' })),
      // This is scope data, not model instructions. Paths, file content,
      // provider IDs and remote credentials are intentionally absent.
      approvedScope: binding.scope_evidence.slice(0, 1000),
    })),
    event: { action: context.triggerAction || null, authoritative: Boolean(context.triggerAction) },
    latestMessage: context.requestText ?? context.source?.body ?? context.ticket?.description ?? '',
    history: context.history.map((message) => ({ id: message.id, role: message.sender_type, body: message.body.slice(0, 4000) })),
  }
}
