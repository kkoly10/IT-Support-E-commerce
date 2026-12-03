import { discoveryRevision } from './service-request.js'
import { ActivationError, activationBlockers, createWrittenOffer, transitionOrder } from './client-activation.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STAFF = new Set(['admin', 'super_admin'])
const ACTION_FIELDS = Object.freeze({
  accept: ['acknowledged', 'acceptedName', 'termsVersion', 'termsHash', 'offerHash'],
  decline: [], withdraw: [], begin_onboarding: [], activate: [], complete_setup: [],
  record_agreement: ['attested', 'reference'], record_payment: ['attested', 'reference'],
  verify_check: ['checkKey', 'evidence'],
})
const OFFER_FIELDS = ['action', 'organizationId', 'requestId', 'expectedRequestRevision',
  'authorizedSignerUserId', 'service', 'users', 'monthlyCents', 'setupCents', 'oneTimeCents',
  'scopeSummary', 'exclusions', 'externalCosts', 'supportWindow', 'pricingExplanation', 'termsText']
const DB_ERRORS = Object.freeze({
  activation_service_only: [403, 'This action requires the authenticated activation service.'],
  activation_actor_invalid: [403, 'Your current portal membership is unavailable. Sign in again.'],
  activation_forbidden: [403, 'This action is not available to your account.'],
  activation_signer_invalid: [403, 'Only the currently designated customer signer may accept or decline this offer.'],
  activation_organization_not_found: [404, 'Client organization not found.'],
  activation_order_not_found: [404, 'Service order not found.'],
  activation_invalid_request: [400, 'Invalid activation request. Reload the form and review its values.'],
  activation_invalid_offer: [400, 'The written offer is incomplete or invalid. Review its scope, prices and terms.'],
  activation_request_conflict: [409, 'This request ID was already used for different details. Reload the current state before starting a new action.'],
  activation_revision_conflict: [409, 'This order changed. Reload the latest state before continuing.'],
  activation_request_changed: [409, 'The customer changed their request. Reload the latest request before quoting.'],
  activation_already_active: [409, 'Existing active clients require a separate renewal or change-order workflow.'],
  activation_organization_ineligible: [409, 'This account is paused, closed or otherwise unavailable for this activation action. Ask Kocre to review its status.'],
  activation_current_order_exists: [409, 'A current offer or service already exists. Withdraw an unaccepted offer before publishing another.'],
  activation_legacy_order: [409, 'This order uses the existing manual activation workflow. Reload its current actions.'],
  activation_invalid_state: [409, 'This action is not available for the current order state. Reload the latest record.'],
  activation_offer_expired: [409, 'This offer has expired. Ask Kocre for a new quote.'],
  activation_acknowledgement_required: [400, 'Confirm the exact offer terms and provide your full name.'],
  activation_terms_changed: [409, 'The displayed offer does not match the published terms. Reload the exact offer before accepting.'],
  activation_evidence_required: [400, 'Confirm the genuine evidence and provide a reference with at least eight characters.'],
  activation_unknown_check: [400, 'Unknown onboarding requirement.'],
  activation_setup_incomplete: [409, 'Setup is incomplete. Verify the executed agreement, actual payment evidence and every service requirement.'],
  activation_internal_test_billing_disabled: [409, 'Internal test accounts do not record payment or billing evidence.'],
})

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}
function fail(message, status = 400, code = 'activation_invalid') { throw new ActivationError(message, status, code) }
function isStaff(auth) { return STAFF.has(auth.profile?.role) }
function orgIdFor(auth, supplied) {
  if (isStaff(auth)) {
    if (!UUID.test(String(supplied || ''))) fail('Select a client organization.', 400, 'activation_organization_required')
    return supplied.toLowerCase()
  }
  if (auth.profile?.role !== 'client' || !UUID.test(String(auth.profile.organization_id || ''))) {
    fail('Client workspace required.', 403, 'activation_forbidden')
  }
  if (supplied && (typeof supplied !== 'string' || supplied.toLowerCase() !== auth.profile.organization_id.toLowerCase())) fail('This organization is not available to your account.', 403, 'activation_forbidden')
  return auth.profile.organization_id
}
function checked(result, message, code = 'activation_unavailable') {
  if (result.error) fail(message, 503, code)
  return result.data
}
function actionResult(result) {
  if (!result.error) return result.data
  const known = Object.hasOwn(DB_ERRORS, result.error.message) ? DB_ERRORS[result.error.message] : null
  if (known) fail(known[1], known[0], result.error.message)
  // Database/provider details can contain internal schema or submitted input.
  // Unknown and transport failures remain retryable with the exact request ID.
  fail('The activation result could not be confirmed. Retry the same saved request.', 503, 'activation_result_unknown')
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}
function samePayload(left, right) { return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right)) }
function checkFields(payload, allowed) {
  if (Object.keys(payload).some(key => !allowed.includes(key))) fail('This form contains unsupported fields. Reload it before submitting.', 400, 'activation_invalid_request')
}
function requestId(payload) {
  if (!UUID.test(String(payload.requestId || ''))) fail('A stable request ID is required. Reload the form before submitting.', 400, 'activation_request_id_required')
  return payload.requestId
}
function publicOrder(order) {
  const blockers = activationBlockers(order)
  const ready = order.activation_mode === 'acceptance'
    ? Boolean(order.setup_completed_at && blockers.length === 0)
    : order.status === 'active'
  return { ...order, setup_ready: ready, setup_blockers: ready ? [] : blockers }
}
function receiptResponse(result, id, status = 200, organizationId, orderId) {
  const order = result?.order
  if (!result || result.accepted !== true || String(result.requestId || '').toLowerCase() !== id.toLowerCase() || !UUID.test(String(order?.id || '')) ||
    order.activation_mode !== 'acceptance' || !Number.isInteger(order.revision) || order.revision < 0 ||
    !['offered', 'active', 'declined', 'withdrawn'].includes(order.status) ||
    !/^[0-9a-f]{64}$/.test(String(order.terms_hash || '')) || !/^[0-9a-f]{64}$/.test(String(order.offer_hash || '')) ||
    (organizationId && order.organization_id !== organizationId) || (orderId && order.id !== orderId)) {
    fail('The activation result could not be confirmed. Retry the same saved request.', 503, 'activation_result_unknown')
  }
  const visible = publicOrder(order)
  return json({ accepted: true, requestId: id, order: visible, blockers: visible.setup_blockers }, status)
}

async function loadOrg(service, orgId) {
  const org = checked(await service.from('organizations')
    .select('id,name,client_status,plan,discovery_profile,is_internal_test,support_ready,onboarding_status,payment_status,agreement_status')
    .eq('id', orgId).maybeSingle(), 'Could not load the organization. Please retry.')
  if (!org) fail('Organization not found.', 404, 'activation_organization_not_found')
  return org
}
async function loadOrders(service, orgId) {
  return checked(await service.from('service_orders').select('*').eq('organization_id', orgId)
    .order('offered_at', { ascending: false }).limit(10),
  'Client Activation is not configured or is unavailable. Please retry after the activation migration is ready.') || []
}
async function designatedSigners(service, orgId) {
  return checked(await service.from('profiles').select('id,email,full_name,role')
    .eq('organization_id', orgId).eq('role', 'client'), 'Could not load the customer portal members for the offer.') || []
}
async function updateOrder(service, order, patch) {
  const updated = checked(await service.from('service_orders')
    .update({ ...patch, revision: order.revision + 1, updated_at: new Date().toISOString() })
    .eq('id', order.id).eq('organization_id', order.organization_id).eq('revision', order.revision)
    .select('*').maybeSingle(), 'Could not update the service order. Please retry.')
  if (!updated) fail('Another update changed this order. Reload the latest state before continuing.', 409, 'activation_revision_conflict')
  return updated
}
// This repair path is intentionally limited to pre-existing manual orders.
async function syncLegacyOrganization(service, order) {
  if (order.activation_mode === 'acceptance') fail('Use the atomic offer activation workflow.', 409, 'activation_invalid_state')
  if (order.status === 'onboarding') {
    checked(await service.from('organizations').update({ client_status: 'onboarding', onboarding_status: 'in_progress' })
      .eq('id', order.organization_id), 'Offer accepted, but customer onboarding could not be synchronized. Retry this action.')
  }
  if (order.status === 'active') {
    checked(await service.from('organizations').update({
      plan: order.service_key, team_size: order.supported_users,
      client_status: 'active', onboarding_status: 'completed', support_ready: true,
      agreement_status: 'signed', payment_status: 'active',
      support_activated_at: order.activated_at, needs_human_review: false,
    }).eq('id', order.organization_id), 'Order activated, but the client account could not be synchronized. Retry activation.')
  }
}

export function createClientActivationHandlers({ requireUser, now = () => new Date().toISOString(), logger = console }) {
  async function authenticate() {
    const auth = await requireUser()
    if (auth.error) fail(auth.error, auth.status || 401, 'activation_auth_required')
    if (!UUID.test(String(auth.user?.id || '')) || auth.profile?.id !== auth.user.id ||
      !['client', 'admin', 'super_admin'].includes(auth.profile?.role)) {
      fail('Your authenticated portal membership is unavailable. Sign in again.', 403, 'activation_actor_invalid')
    }
    if (!auth.user.email_confirmed_at) fail('Confirm your email before reviewing a service offer.', 403, 'activation_email_unconfirmed')
    return auth
  }
  function errorResponse(error, operation) {
    const known = error instanceof ActivationError
    if (!known) logger.error('Activation request failed.', { operation })
    return json({ error: known ? error.message : 'The activation result is unavailable. Retry the same saved request.',
      code: known ? error.code : 'activation_result_unknown' }, known ? error.status : 503)
  }
  async function GET(request) {
    try {
      const auth = await authenticate()
      const orgId = orgIdFor(auth, new URL(request.url).searchParams.get('organizationId'))
      const [org, orders] = await Promise.all([loadOrg(auth.service, orgId), loadOrders(auth.service, orgId)])
      return json({
        viewerId: auth.user.id,
        organization: { id: org.id, name: org.name, clientStatus: org.client_status, plan: org.plan,
          isInternalTest: Boolean(org.is_internal_test), supportReady: Boolean(org.support_ready),
          onboardingStatus: org.onboarding_status, paymentStatus: org.payment_status, agreementStatus: org.agreement_status },
        desiredGoals: typeof org.discovery_profile?.desired_goals === 'string' ? org.discovery_profile.desired_goals.slice(0, 2000) : '',
        selection: org.discovery_profile?.service_selection || null,
        requestRevision: discoveryRevision(org.discovery_profile),
        orders: orders.map(publicOrder), isAdmin: isStaff(auth),
        signerCandidates: isStaff(auth) ? await designatedSigners(auth.service, orgId) : [],
        canAccept: auth.profile.role === 'client' && ['lead', 'onboarding'].includes(org.client_status) && orders.some(order => order.status === 'offered' &&
          order.authorized_signer_user_id === auth.user.id && Date.parse(order.quote_valid_until) > Date.parse(now())),
      })
    } catch (error) { return errorResponse(error, 'get') }
  }
  async function POST(request) {
    try {
      const origin = request.headers.get('origin')
      if (origin && origin !== new URL(request.url).origin) fail('This action must originate from Kocre IT.', 403, 'activation_origin_forbidden')
      const auth = await authenticate()
      const raw = await request.text()
      if (new TextEncoder().encode(raw).length > 65536) fail('This activation request is too large.', 413, 'activation_request_too_large')
      let payload
      try { payload = JSON.parse(raw) } catch { fail('Invalid activation action.', 400, 'activation_invalid_request') }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('Invalid activation action.', 400, 'activation_invalid_request')
      const orgId = orgIdFor(auth, payload.organizationId)
      const staff = isStaff(auth)
      const action = payload.action
      if (action === 'offer') {
        if (!staff) fail('Only Kocre can publish an offer.', 403, 'activation_forbidden')
        checkFields(payload, OFFER_FIELDS)
        const id = requestId(payload)
        // Recover a committed offer before deriving fields from mutable discovery.
        const prior = checked(await auth.service.from('service_order_requests').select('*').eq('id', id).maybeSingle(),
          'Could not confirm whether this offer request already completed. Retry the same saved request.', 'activation_result_unknown')
        if (prior) {
          if (prior.actor_id !== auth.user.id || prior.organization_id !== orgId || prior.action !== 'offer' || !samePayload(prior.client_payload, payload)) {
            fail(DB_ERRORS.activation_request_conflict[1], 409, 'activation_request_conflict')
          }
          return receiptResponse(prior.result, id, 201, orgId)
        }
        const org = await loadOrg(auth.service, orgId)
        if (org.client_status === 'active') fail(DB_ERRORS.activation_already_active[1], 409, 'activation_already_active')
        if (!['lead', 'onboarding'].includes(org.client_status)) fail(DB_ERRORS.activation_organization_ineligible[1], 409, 'activation_organization_ineligible')
        if (payload.expectedRequestRevision !== discoveryRevision(org.discovery_profile)) {
          fail(DB_ERRORS.activation_request_changed[1], 409, 'activation_request_changed')
        }
        const candidates = await designatedSigners(auth.service, orgId)
        if (!candidates.some(candidate => candidate.id === payload.authorizedSignerUserId)) {
          fail('Choose an existing client portal user as the authorized offer signer.', 403, 'activation_signer_invalid')
        }
        let selection = org.discovery_profile?.service_selection
        if (payload.service !== undefined || payload.users !== undefined) {
          if (typeof payload.service !== 'string' || !Number.isInteger(payload.users) || payload.users < 1 || payload.users > 250) {
            fail('Choose a service and a whole supported-user count from 1 to 250.', 400, 'activation_invalid_offer')
          }
          selection = { service: payload.service, users: payload.users }
        }
        const offer = createWrittenOffer(selection, payload, auth.user.id, now(), { activationMode: 'acceptance' })
        const { source_selection, quote_valid_until, offered_at, offered_by, status, check_evidence, revision, ...immutableOffer } = offer
        const result = actionResult(await auth.service.rpc('service_order_publish', {
          p_actor: auth.user.id, p_request: id, p_organization: orgId,
          p_expected_discovery: org.discovery_profile, p_offer: immutableOffer, p_client_payload: payload,
        }))
        return receiptResponse(result, id, 201, orgId)
      }
      if (!Object.hasOwn(ACTION_FIELDS, action)) fail('Unknown activation action.', 400, 'activation_invalid_request')
      if (!UUID.test(String(payload.orderId || ''))) fail('Select a valid service order.', 400, 'activation_order_required')
      const order = checked(await auth.service.from('service_orders').select('*')
        .eq('id', payload.orderId).eq('organization_id', orgId).maybeSingle(), 'Could not load this service order.')
      if (!order) fail('Service order not found.', 404, 'activation_order_not_found')
      if (['accept', 'decline'].includes(action)) {
        if (staff || auth.user.id !== order.authorized_signer_user_id) fail(DB_ERRORS.activation_signer_invalid[1], 403, 'activation_signer_invalid')
      } else if (!staff) fail('Only Kocre can verify setup evidence or operational readiness.', 403, 'activation_forbidden')
      if (order.activation_mode === 'acceptance') {
        checkFields(payload, ['action', 'organizationId', 'orderId', 'expectedRevision', 'requestId', ...ACTION_FIELDS[action]])
        const id = requestId(payload)
        if (!Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0 || payload.expectedRevision > 2147483647) fail('A valid order revision is required.', 400, 'activation_invalid_request')
        const actionPayload = Object.fromEntries(ACTION_FIELDS[action].filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]))
        const result = actionResult(await auth.service.rpc('service_order_action', {
          p_actor: auth.user.id, p_request: id, p_organization: orgId, p_order: order.id,
          p_expected_revision: payload.expectedRevision, p_action: action, p_payload: actionPayload,
        }))
        return receiptResponse(result, id, 200, orgId, order.id)
      }
      // Pre-existing manual offers retain their original workflow and sync retry.
      if (!Number.isInteger(payload.expectedRevision) || payload.expectedRevision !== order.revision) {
        fail('This order changed. Reload the latest state before continuing.', 409, 'activation_revision_conflict')
      }
      if (staff && ((action === 'activate' && order.status === 'active' && order.activated_at) ||
        (action === 'begin_onboarding' && order.status === 'onboarding' && order.onboarding_started_at))) {
        await syncLegacyOrganization(auth.service, order)
        const result = publicOrder(order)
        return json({ order: result, blockers: result.setup_blockers })
      }
      const patch = transitionOrder(order, action, payload, auth.user.id, now())
      const updated = await updateOrder(auth.service, order, patch)
      if (action === 'begin_onboarding' || action === 'activate') await syncLegacyOrganization(auth.service, updated)
      const result = publicOrder(updated)
      return json({ order: result, blockers: result.setup_blockers })
    } catch (error) { return errorResponse(error, 'post') }
  }
  return { GET, POST }
}
