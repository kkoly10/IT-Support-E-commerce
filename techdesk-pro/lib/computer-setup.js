import { SupportError, isStaff } from './support/contracts.js'
import { createPersonalCommandsEnrollmentClient, enrollmentInvitation, invitationHash, DIAGNOSTIC_POLICY } from './technician/personal-commands-enrollment.js'

const checked = result => { if (result.error) throw result.error; return result.data }
const expiry = value => Date.parse(value)
export const SETUP_FIELDS = 'enrollment_id,organization_id,request_id,requested_by,integration_id,invitation_hash,invitation_expires_at,desired_state,phase,provider_revision,provider_status,revoke_request_id,revoked_at,last_synced_at,created_at'
export const DIAGNOSTIC_FIELDS = 'id,enrollment_id,organization_id,requested_by,scope_kind,service_order_id,scope_evidence,policy_id,expected_revision,expires_at,binding_id,confirmed_at,cancelled_at,closure_reason,created_at'

export function automaticEnrollmentConfigured() {
  try {
    createPersonalCommandsEnrollmentClient()
    enrollmentInvitation({ organizationId: '00000000-0000-4000-8000-000000000001', enrollmentId: '00000000-0000-4000-8000-000000000002' })
    return true
  } catch { return false }
}
export function automaticSetupAllowed(organization, configured, customerRelease = process.env.KOCRE_PC_CUSTOMER_SETUP_ENABLED === 'true') {
  return configured && (organization.is_internal_test === true || customerRelease)
}

export function computerSetupView(enrollment, operation, authorization, { profile, organization, configured, now = Date.now(), customerRelease = false } = {}) {
  const automatic = Boolean(operation) || automaticSetupAllowed(organization, configured, customerRelease) && ['win32', 'darwin'].includes(enrollment.platform)
  if (!automatic) return {
    mode: 'assisted', phase: enrollment.status === 'revoked' ? 'revoked' : enrollment.status === 'verified' ? 'verified' : 'not_prepared',
    expiresAt: null, canPrepare: false, canDownload: false, canReconcile: false, canAuthorizeDiagnostics: false,
    grant: { state: 'unavailable', expiresAt: null }, runtime: { available: false },
  }
  const revoked = enrollment.status === 'revoked' || operation?.desired_state === 'revoked'
  const expired = operation && expiry(operation.invitation_expires_at) <= now && !['consumed', 'revoked'].includes(operation.phase)
  const phase = revoked ? operation?.phase === 'revoked' ? 'revoked' : 'disconnecting'
    : enrollment.status === 'verified' ? 'verified' : expired ? 'expired' : operation?.phase || 'not_prepared'
  const grant = operation?.provider_status?.grant
  const pending = authorization && !authorization.confirmed_at && !authorization.cancelled_at
  const grantState = revoked ? operation?.phase === 'revoked' ? 'revoked' : 'disconnecting'
    : pending ? 'pending' : grant?.revokedAt ? 'revoked' : grant?.expiresAt && grant.expiresAt <= now ? 'expired'
      : grant?.active === true ? 'active' : 'none'
  const eligible = !['paused', 'former'].includes(organization.client_status)
  const canAuthorize = isStaff(profile) && configured && eligible && !revoked && enrollment.status === 'verified'
    && enrollment.verification_source === 'hub_enrollment' && (organization.is_internal_test === true || organization.client_status === 'active' && organization.support_ready === true)
    && (!pending || authorization.requested_by === profile.id)
  return {
    mode: 'automatic', phase, expiresAt: operation?.invitation_expires_at || null,
    canPrepare: configured && eligible && !revoked && !expired && enrollment.status === 'requested'
      && (!operation || operation.requested_by === profile.id),
    canDownload: Boolean(configured && eligible && !revoked && !expired && enrollment.status === 'requested' && operation?.phase === 'invited'),
    requestId: operation?.requested_by === profile.id ? operation.request_id : null,
    canReconcile: Boolean(operation) && configured && !(operation.phase === 'revoked' && revoked),
    canAuthorizeDiagnostics: Boolean(canAuthorize),
    ...(isStaff(profile) && pending && authorization.requested_by === profile.id ? {
      diagnosticRequestId: authorization.id, diagnosticEvidence: authorization.scope_evidence,
    } : {}),
    grant: { state: grantState, expiresAt: grant?.expiresAt ? new Date(grant.expiresAt).toISOString() : authorization?.expires_at || null },
    runtime: { available: false, qualification: 'internal_validation', message: 'Kocre is qualifying the compatible installation package. Use the setup file only with the Kocre-provided runtime.' },
  }
}

function statusInput(enrollment, operation) {
  return { organizationId: operation.organization_id, enrollmentId: operation.enrollment_id,
    invitationHash: operation.invitation_hash, requestId: operation.request_id,
    label: Array.from(enrollment.name).slice(0, 40).join(''), platform: enrollment.platform, expiresAt: expiry(operation.invitation_expires_at) }
}

const uncertain = () => new SupportError('Your setup request is saved, but its current result could not be confirmed. Refresh or retry the same saved request.', 503, 'computer_setup_status_unavailable')

export function createComputerSetupManager({ service, getPc = createPersonalCommandsEnrollmentClient, getInvitation = enrollmentInvitation, now = Date.now } = {}) {
  async function operation(enrollmentId) {
    return checked(await service.from('computer_setup_operations').select(SETUP_FIELDS).eq('enrollment_id', enrollmentId).maybeSingle())
  }
  const record = (actorId, enrollmentId, status) => service.rpc('computer_setup_record', { p_actor: actorId, p_enrollment: enrollmentId, p_status: status }).then(checked)
  async function revoked(actorId, enrollment, row, pc) {
    const status = await pc.revoke({ organizationId: row.organization_id, enrollmentId: row.enrollment_id, requestId: row.revoke_request_id })
    return record(actorId, enrollment.id, status)
  }
  async function reconcile(actorId, enrollment, { staff = false } = {}) {
    let row = await operation(enrollment.id)
    if (!row) throw new SupportError('This computer does not have an automatic setup request.', 409, 'computer_setup_not_found')
    const pc = getPc()
    if (pc.integrationId !== row.integration_id) throw new SupportError('The setup connection needs Kocre review.', 503, 'computer_setup_unavailable')
    if (row.desired_state === 'revoked' || enrollment.status === 'revoked') return revoked(actorId, enrollment, row, pc)
    let status
    try { status = await pc.status(statusInput(enrollment, row)) }
    catch (error) {
      // Recover only this already-persisted issue with its original UUID/hash
      // and original expiry. An unknown transport outcome is never a new issue.
      if (error.code !== 'INTEGRATION_ENROLLMENT_UNKNOWN' || error.effectOutcome !== 'not_started') throw error
      status = await pc.issue(statusInput(enrollment, row))
    }
    row = await record(actorId, enrollment.id, status)
    if (row.desired_state === 'revoked' && row.phase !== 'revoked') row = await revoked(actorId, enrollment, row, pc)
    else if (staff && row.desired_state === 'active') checked(await service.rpc('computer_diagnostics_reconcile', { p_actor: actorId, p_enrollment: enrollment.id, p_status: status }))
    return row
  }
  return Object.freeze({
    operation, reconcile,
    async prepare(actorId, enrollment, requestId) {
      const pc = getPc()
      const bound = { organizationId: enrollment.organization_id, enrollmentId: enrollment.id }
      const invitation = getInvitation(bound)
      let row = checked(await service.rpc('computer_setup_prepare', {
        p_actor: actorId, p_request: requestId, p_enrollment: enrollment.id,
        p_integration: pc.integrationId, p_invitation_hash: invitationHash(invitation),
      }))
      if (!row?.enrollment_id || row.enrollment_id !== enrollment.id || row.request_id !== requestId) throw new Error('Invalid setup receipt')
      try {
        const status = await pc.issue(statusInput(enrollment, row))
        row = await record(actorId, enrollment.id, status)
        if (row.desired_state === 'revoked' && row.phase !== 'revoked') row = await revoked(actorId, enrollment, row, pc)
        const installation = row.desired_state === 'active' && row.phase === 'invited' && expiry(row.invitation_expires_at) > now()
          ? { protocolVersion: 2, url: pc.origin, invitation, ...bound, platform: enrollment.platform, expiresAt: expiry(row.invitation_expires_at) } : null
        return { operation: row, installation }
      } catch { throw uncertain() }
    },
    async download(actorId, enrollment) {
      let row = await operation(enrollment.id)
      if (!row) throw new SupportError('Prepare this computer’s setup before downloading its connection file.', 409, 'computer_setup_not_found')
      const pc = getPc(), bound = { organizationId: row.organization_id, enrollmentId: row.enrollment_id }
      if (pc.integrationId !== row.integration_id) throw new SupportError('The setup connection needs Kocre review.', 503, 'computer_setup_unavailable')
      const invitation = getInvitation(bound)
      if (invitationHash(invitation) !== row.invitation_hash) throw new SupportError('This setup file can no longer be recovered. Cancel this setup and create a new computer enrollment.', 409, 'computer_setup_key_changed')
      // Recovery never creates another invitation and never claims the original
      // issuer is the currently signed-in customer or staff member.
      const status = await pc.status(statusInput(enrollment, row))
      row = await record(actorId, enrollment.id, status)
      if (row.desired_state === 'revoked' && row.phase !== 'revoked') row = await revoked(actorId, enrollment, row, pc)
      return { operation: row, installation: row.desired_state === 'active' && row.phase === 'invited' && expiry(row.invitation_expires_at) > now()
        ? { protocolVersion: 2, url: pc.origin, invitation, ...bound, platform: enrollment.platform, expiresAt: expiry(row.invitation_expires_at) } : null }
    },
    async authorize(actorId, enrollment, requestId, scopeEvidence) {
      const pc = getPc()
      let row = await operation(enrollment.id)
      if (!row || pc.integrationId !== row.integration_id) throw new SupportError('The setup connection needs Kocre review.', 503, 'computer_setup_unavailable')
      const authorizationRow = async () => checked(await service.from('computer_diagnostic_authorizations').select(DIAGNOSTIC_FIELDS).eq('id', requestId).maybeSingle())
      async function reconcileApproval() {
        const status = await pc.status(statusInput(enrollment, row))
        row = await record(actorId, enrollment.id, status)
        if (row.desired_state === 'revoked') throw new SupportError('This computer has been disconnected. A new enrollment is required.', 409, 'computer_enrollment_revoked')
        const result = checked(await service.rpc('computer_diagnostics_reconcile', { p_actor: actorId, p_enrollment: enrollment.id, p_status: status }))
        if (['expired', 'superseded', 'approval_invalid'].includes(result.state) && result.authorization?.id === requestId) {
          throw new SupportError('The saved diagnostic authorization is no longer current. Its outcome has been checked; submit a new authorization to continue.', 409, 'computer_diagnostics_closed')
        }
        return result
      }
      await reconcileApproval()
      const authorization = checked(await service.rpc('computer_diagnostics_prepare', {
        p_actor: actorId, p_request: requestId, p_enrollment: enrollment.id, p_evidence: scopeEvidence,
      }))
      if (authorization.confirmed_at) return authorization
      try {
        const status = await pc.grant({ organizationId: row.organization_id, enrollmentId: row.enrollment_id,
          requestId: authorization.id, deviceId: enrollment.pc_device_id, policyId: DIAGNOSTIC_POLICY,
          expectedRevision: authorization.expected_revision, expiresAt: expiry(authorization.expires_at) })
        if (status.phase === 'revoked') { await record(actorId, enrollment.id, status); throw uncertain() }
        return checked(await service.rpc('computer_diagnostics_confirm', { p_actor: actorId, p_request: authorization.id, p_status: status }))
      } catch {
        try {
          const recovered = await reconcileApproval()
          if (recovered.state === 'confirmed' && recovered.authorization?.id === requestId) return recovered.authorization
          const saved = await authorizationRow()
          if (saved?.confirmed_at) return saved
          if (saved?.cancelled_at) throw new SupportError('The saved diagnostic authorization is no longer current. Submit a new authorization to continue.', 409, 'computer_diagnostics_closed')
        } catch (error) { if (error instanceof SupportError && error.status === 409) throw error }
        throw uncertain()
      }
    },
    async disconnect(actorId, enrollment) {
      const row = await operation(enrollment.id)
      if (!row) return { providerPending: false }
      try { await revoked(actorId, enrollment, row, getPc()); return { providerPending: false } }
      catch { return { providerPending: true } }
    },
  })
}
