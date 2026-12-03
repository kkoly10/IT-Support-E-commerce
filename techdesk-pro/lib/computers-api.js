import { id, isStaff, json, text, SupportError } from './support/contracts.js'
import { createPersonalCommandsClient } from './technician/personal-commands.js'
import { ASSISTED_SETUP, computerView, enrollmentAccess, ENROLLMENT_ORDER_STATES, normalizeComputerRegistration } from './computer-enrollment.js'
import { createPersonalCommandsEnrollmentClient } from './technician/personal-commands-enrollment.js'
import { automaticEnrollmentConfigured, automaticSetupAllowed, computerSetupView, createComputerSetupManager, SETUP_FIELDS, DIAGNOSTIC_FIELDS } from './computer-setup.js'

const ENROLLMENT_FIELDS = 'id,organization_id,device_id,requested_by,name,platform,basis,service_order_id,status,pc_device_id,verified_by,verified_at,created_at,revoked_at,verification_source'
const BINDING_FIELDS = 'id,organization_id,device_id,pc_device_id,approved_runbooks,runbook_config,scope_kind,service_order_id,scope_evidence,approved_by,expires_at,revoked_at,provider_kind,provider_enrollment_id,provider_integration_id,provider_grant_revision'
function checked(result) { if (result.error) throw result.error; return result.data }
function connectionConfigured() { try { createPersonalCommandsClient(); return true } catch { return false } }
function assertOrigin(request) {
  if (request.headers.get('sec-fetch-site') === 'cross-site' || request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) throw new SupportError('This request must come from this website.', 403, 'forbidden')
}
function failure(error) {
  if (error instanceof SupportError) return error
  const message = String(error?.message || '')
  if (/computer_actor_invalid|computer_forbidden/.test(message) || error?.code === '42501' && !/computer_onboarding_required|computer_organization_unavailable/.test(message)) return new SupportError('This computer is not available to your account.', 403, 'forbidden')
  if (/computer_onboarding_required/.test(message)) return new SupportError('An accepted service offer is required before computer setup.', 409, 'computer_onboarding_required')
  if (/computer_organization_unavailable/.test(message)) return new SupportError('Computer setup is unavailable while this account is paused or closed.', 409, 'computer_organization_unavailable')
  if (/computer_pending_limit/.test(message) || error?.code === '54000') return new SupportError('This organization already has 20 setup requests. Complete or cancel an existing request first.', 429, 'computer_pending_limit')
  if (/computer_enrollment_revoked/.test(message)) return new SupportError('This computer has been disconnected. Create a new setup request to enroll it again.', 409, 'computer_enrollment_revoked')
  if (/computer_not_found/.test(message)) return new SupportError('Computer setup request not found.', 404, 'not_found')
  if (error?.code === 'PT409' && /^computer_(?:setup|diagnostics|support|grant|verification)_/.test(message)) return new SupportError('Computer setup or its support authorization changed. Refresh the saved request before continuing.', 409, 'computer_setup_conflict')
  if (error?.code === '23505' || /computer_request_conflict|computer_device_already_registered|computer_pc_already_assigned|computer_identity_immutable/.test(message)) return new SupportError('The registration or computer identity is already assigned. Reload the current record before continuing.', 409, 'computer_request_conflict')
  if (['22023', '23514'].includes(error?.code)) return new SupportError('The computer setup details could not be verified. Reload and check the selected computer.', 400, 'computer_input_invalid')
  return new SupportError('The result could not be confirmed. Refresh the computer list, or retry your saved request with the same details.', 503, 'computer_unavailable')
}

export function createComputerHandlers({ requireUser, getPc = createPersonalCommandsClient, configured = connectionConfigured,
  getEnrollmentPc = createPersonalCommandsEnrollmentClient, enrollmentConfigured = automaticEnrollmentConfigured,
  getInvitation, customerRelease = process.env.KOCRE_PC_CUSTOMER_SETUP_ENABLED === 'true', now = Date.now, logger = console, staff = false }) {
  async function authenticate() {
    const auth = await requireUser()
    if (auth.error) throw new SupportError(auth.error, auth.status || 401, 'authentication_required')
    if (!auth.user?.email_confirmed_at || auth.profile?.id !== auth.user?.id || !auth.profile?.organization_id || !['client', 'admin', 'super_admin'].includes(auth.profile?.role) || staff && !isStaff(auth.profile)) throw new SupportError(staff ? 'Kocre staff access is required.' : 'A verified account is required.', 403, 'forbidden')
    return auth
  }

  async function scope(auth, organizationId) {
    if (!staff && organizationId !== auth.profile.organization_id) throw new SupportError('This organization is not available to your account.', 403, 'forbidden')
    const organization = checked(await auth.service.from('organizations').select('id,name,client_status,support_ready,is_internal_test').eq('id', organizationId).maybeSingle())
    if (!organization) throw new SupportError('Organization not found.', 404, 'not_found')
    return organization
  }

  async function snapshot(auth, organizationId, includeOrganizations = false) {
    const organization = await scope(auth, organizationId)
    const [enrollmentsResult, ordersResult, bindingsResult, legacyResult, organizationsResult, setupResult, authorizationResult] = await Promise.all([
      auth.service.from('computer_enrollments').select(ENROLLMENT_FIELDS).eq('organization_id', organizationId).order('created_at', { ascending: false }).limit(201),
      auth.service.from('service_orders').select('id,organization_id,status,service_key').eq('organization_id', organizationId).order('offered_at', { ascending: false }).limit(100),
      auth.service.from('support_device_bindings').select(BINDING_FIELDS).eq('organization_id', organizationId).is('revoked_at', null).limit(201),
      staff ? auth.service.from('devices').select('id,name').eq('organization_id', organizationId).order('created_at', { ascending: false }).limit(201) : Promise.resolve({ data: [] }),
      includeOrganizations ? auth.service.from('organizations').select('id,name').order('name', { ascending: true }).limit(501) : Promise.resolve({ data: [] }),
      auth.service.from('computer_setup_operations').select(SETUP_FIELDS).eq('organization_id', organizationId).limit(201),
      auth.service.from('computer_diagnostic_authorizations').select(DIAGNOSTIC_FIELDS).eq('organization_id', organizationId).is('confirmed_at', null).is('cancelled_at', null).limit(201),
    ])
    const enrollments = checked(enrollmentsResult) || [], orders = checked(ordersResult) || [], bindings = checked(bindingsResult) || []
    const legacy = checked(legacyResult) || [], organizations = checked(organizationsResult) || []
    const setupOperations = checked(setupResult) || [], authorizations = checked(authorizationResult) || []
    if (enrollments.length > 200 || bindings.length > 200 || legacy.length > 200 || organizations.length > 500 || setupOperations.length > 200 || authorizations.length > 200) throw new SupportError('This list is too large for this view. Contact Kocre to review the complete computer inventory.', 409, 'computer_inventory_limit')
    const approverIds = [...new Set(bindings.map(binding => binding.approved_by).filter(Boolean))]
    const approvers = approverIds.length ? checked(await auth.service.from('profiles').select('id,role').in('id', approverIds)) || [] : []
    let providerDevices = null, checkedAt = null, connectionError = null
    if (staff || enrollments.some(row => row.status === 'verified' && row.verification_source !== 'hub_enrollment')) {
      if (!configured()) connectionError = 'PC_NOT_CONFIGURED'
      else {
        try { providerDevices = await getPc().listDevices(); checkedAt = new Date(now()).toISOString() }
        catch (error) { connectionError = /^[A-Z][A-Z0-9_]{1,79}$/.test(error?.code || '') ? error.code : 'PC_UNAVAILABLE' }
      }
    }
    const access = enrollmentAccess(organization, orders, staff), automaticConfigured = enrollmentConfigured()
    const activeBindings = bindings.filter(binding => {
      if (binding.provider_kind !== 'integration') return true
      const op = setupOperations.find(item => item.enrollment_id === binding.provider_enrollment_id)
      const grant = op?.provider_status?.grant
      return op?.desired_state === 'active' && op.phase === 'consumed' && op.integration_id === binding.provider_integration_id
        && grant?.active === true && grant.revision === binding.provider_grant_revision && grant.expiresAt === Date.parse(binding.expires_at)
    })
    const data = {
      viewerId: auth.user.id,
      organization: { id: organization.id, name: organization.name },
      canRegister: access.allowed, registrationReason: access.reason,
      orders: orders.filter(order => ENROLLMENT_ORDER_STATES.includes(order.status)).map(order => ({ id: order.id, serviceKey: order.service_key, status: order.status })),
      computers: enrollments.map(row => {
        const operation = setupOperations.find(item => item.enrollment_id === row.id)
        const authorization = authorizations.find(item => item.enrollment_id === row.id)
        const fresh = operation?.last_synced_at && Date.parse(operation.last_synced_at) > now() - 60000
        const device = fresh && operation.desired_state === 'active' && operation.provider_status?.device
        const managedDevices = device ? [{ ...device, lastSeen: device.lastSeen ? new Date(device.lastSeen).toISOString() : null }] : []
        return {
          ...computerView(row, { organization, orders, bindings: activeBindings, approvers,
            providerDevices: row.verification_source === 'hub_enrollment' ? managedDevices : providerDevices,
            checkedAt: row.verification_source === 'hub_enrollment' ? operation?.last_synced_at : checkedAt, profile: auth.profile, now: now() }),
          verificationSource: row.status === 'verified' ? row.verification_source || 'staff' : null,
          setup: computerSetupView(row, operation, authorization, { profile: auth.profile, organization, configured: automaticConfigured, customerRelease, now: now() }),
        }
      }),
      setup: automaticSetupAllowed(organization, automaticConfigured, customerRelease)
        ? { mode: 'automatic', message: 'Add your computer, then prepare its one-time setup file. Kocre will provide the compatible runtime during this installation qualification.', runtime: { available: false } }
        : ASSISTED_SETUP,
    }
    if (staff) {
      if (includeOrganizations) data.organizations = organizations.map(row => ({ id: row.id, name: row.name }))
      data.connectedDevices = (providerDevices || []).map(device => ({ id: device.id, label: device.label, hostname: device.hostname, platform: device.platform, status: device.status }))
      data.legacyDevices = legacy.filter(device => !enrollments.some(row => row.device_id === device.id && row.status !== 'revoked')).map(device => ({ id: device.id, name: device.name }))
      if (connectionError) data.connectionError = connectionError
    }
    return data
  }

  async function readPayload(request) {
    let payload
    try {
      if (Number(request.headers.get('content-length')) > 12000) throw new Error()
      const raw = await request.text()
      if (raw.length > 12000) throw new Error()
      payload = JSON.parse(raw)
    } catch { throw new SupportError('Enter a valid computer setup request.', 400, 'computer_input_invalid') }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new SupportError('Enter a valid computer setup request.', 400, 'computer_input_invalid')
    return payload
  }

  async function handle(request, writing) {
    try {
      if (writing) assertOrigin(request)
      const auth = await authenticate()
      if (!writing) {
        const requestedOrg = new URL(request.url).searchParams.get('organizationId')
        const organizationId = requestedOrg ? id(requestedOrg, 'Organization') : auth.profile.organization_id
        return json(await snapshot(auth, organizationId, staff))
      }
      const payload = await readPayload(request)
      let saved, installation, providerPending = false
      const manager = () => createComputerSetupManager({ service: auth.service, getPc: getEnrollmentPc, ...(getInvitation ? { getInvitation } : {}), now })
      if (payload.action === 'register') {
        const normalized = normalizeComputerRegistration(payload, auth.profile, staff)
        await scope(auth, normalized.organizationId)
        // The RPC rechecks live actor, order, organization, uniqueness and
        // immutable request identity under locks, and creates both rows atomically.
        saved = checked(await auth.service.rpc('computer_register', {
          p_actor: auth.user.id, p_request: normalized.requestId,
          p_organization: normalized.organizationId, p_name: normalized.name,
          p_platform: normalized.platform, p_basis: normalized.basis,
          p_service_order: normalized.serviceOrderId, p_scope_evidence: normalized.scopeEvidence,
          p_existing_device: normalized.existingDeviceId,
        }))
      } else if (['verify', 'disconnect', 'prepare_setup', 'download_setup', 'reconcile_setup', 'authorize_diagnostics'].includes(payload.action)) {
        if (payload.action === 'verify' && !staff) throw new SupportError('Kocre staff must verify the installed computer.', 403, 'forbidden')
        if (payload.action === 'authorize_diagnostics' && !staff) throw new SupportError('Kocre staff must authorize computer diagnostics.', 403, 'forbidden')
        const allowed = new Set(['action', 'enrollmentId', ...(payload.action === 'verify' && staff ? ['pcDeviceId'] : []),
          ...(['prepare_setup', 'authorize_diagnostics'].includes(payload.action) ? ['requestId'] : []),
          ...(payload.action === 'authorize_diagnostics' ? ['scopeEvidence'] : [])])
        if (Object.keys(payload).some(key => !allowed.has(key))) throw new SupportError('The computer action contains unsupported fields.', 400, 'computer_input_invalid')
        const enrollmentId = id(payload.enrollmentId, 'Computer setup request')
        const enrollment = checked(await auth.service.from('computer_enrollments').select(ENROLLMENT_FIELDS).eq('id', enrollmentId).maybeSingle())
        if (!enrollment || !staff && enrollment.organization_id !== auth.profile.organization_id) throw new SupportError('Computer setup request not found.', 404, 'not_found')
        const organization = await scope(auth, enrollment.organization_id)
        if (payload.action === 'disconnect') {
          saved = checked(await auth.service.rpc('computer_disconnect', { p_actor: auth.user.id, p_enrollment: enrollmentId }))
          const result = await manager().disconnect(auth.user.id, enrollment)
          providerPending = result.providerPending
        } else if (payload.action === 'prepare_setup') {
          if (!automaticSetupAllowed(organization, enrollmentConfigured(), customerRelease)) throw new SupportError('Kocre is coordinating installation for this account.', 409, 'computer_setup_assisted')
          const result = await manager().prepare(auth.user.id, enrollment, id(payload.requestId, 'Setup request'))
          installation = result.installation
          saved = enrollment
        } else if (payload.action === 'reconcile_setup') {
          await manager().reconcile(auth.user.id, enrollment, { staff })
          saved = enrollment
        } else if (payload.action === 'download_setup') {
          const result = await manager().download(auth.user.id, enrollment)
          installation = result.installation
          saved = enrollment
        } else if (payload.action === 'authorize_diagnostics') {
          await manager().authorize(auth.user.id, enrollment, id(payload.requestId, 'Diagnostic authorization'), text(payload.scopeEvidence, 'Diagnostic scope evidence', 2000, 12))
          saved = enrollment
        } else {
          const pcDeviceId = id(payload.pcDeviceId, 'Connected computer')
          if (enrollment.status === 'revoked') throw new SupportError('This computer has been disconnected.', 409, 'computer_enrollment_revoked')
          if (enrollment.status === 'verified') {
            if (enrollment.pc_device_id !== pcDeviceId) throw new SupportError('A verified computer identity cannot be replaced. Create a new registration.', 409, 'computer_request_conflict')
            saved = enrollment
          } else {
            if (!configured()) throw new SupportError('The Kocre endpoint connection is not configured.', 409, 'connection_not_configured')
            const pc = getPc(), devices = await pc.listDevices(), provider = devices.find(device => device.id === pcDeviceId)
            if (!provider || provider.status !== 'online' || provider.platform !== enrollment.platform) throw new SupportError('The exact computer must be online and match the requested operating system.', 409, 'device_unavailable')
            const catalog = await pc.capabilities(pcDeviceId)
            if (catalog.catalogSource !== 'DEVICE_ANNOUNCEMENT' || catalog.device?.id !== pcDeviceId || catalog.device?.status !== 'online' || catalog.device?.platform !== enrollment.platform || !['system.health', 'system.info'].every(name => catalog.tools?.some(tool => tool.name === name && tool.availability?.supported !== false))) throw new SupportError('The installed computer identity and diagnostic capabilities could not be verified.', 409, 'device_unverified')
            saved = checked(await auth.service.rpc('computer_verify', {
              p_actor: auth.user.id, p_enrollment: enrollmentId, p_pc_device: pcDeviceId,
              p_platform: enrollment.platform,
              p_hostname: typeof provider.hostname === 'string' ? provider.hostname.slice(0, 255) : null,
              p_observed_at: new Date(now()).toISOString(),
            }))
          }
        }
      } else throw new SupportError('Choose a supported computer action.', 400, 'computer_input_invalid')
      if (!saved?.id || !saved?.organization_id) throw new Error('Invalid database receipt')
      try {
        const result = await snapshot(auth, saved.organization_id)
        const computer = result.computers.find(row => row.id === saved.id)
        if (!computer) throw new Error('Saved registration not found in inventory')
        return json({ success: true, computer, ...(installation !== undefined ? { installation } : {}), ...(providerPending ? { providerPending: true } : {}) })
      } catch {
        // A committed action must never be published as a terminal input error.
        // The client retains the exact request and can reconcile it by replay.
        throw new SupportError('Your computer action was saved, but its current status could not be loaded. Refresh or retry the same saved request.', 503, 'computer_status_unavailable')
      }
    } catch (error) {
      const safe = failure(error)
      if (safe.status >= 500) logger.error?.('computer_request_failed', { code: /^[A-Za-z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'request_failed' })
      return json({ error: safe.message, code: safe.code }, safe.status)
    }
  }
  return { GET: request => handle(request, false), POST: request => handle(request, true) }
}
