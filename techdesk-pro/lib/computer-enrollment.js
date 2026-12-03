import { id, isStaff, text, SupportError } from './support/contracts.js'
import { bindingEligibility } from './support/context.js'
import { prepareRunbook } from './technician/runbooks.js'

export const COMPUTER_PLATFORMS = ['win32', 'darwin', 'linux']
export const ENROLLMENT_ORDER_STATES = ['accepted', 'onboarding', 'active']
export const ASSISTED_SETUP = Object.freeze({
  mode: 'assisted',
  message: 'Kocre will coordinate setup for this computer and verify its connection. A self-service Kocre installer is not available yet.',
})

export function enrollmentAccess(organization, orders, staff = false) {
  if (['paused', 'former'].includes(organization.client_status)) return { allowed: false, reason: 'Computer setup is unavailable while this account is paused or closed.' }
  if (staff || orders.some(order => ENROLLMENT_ORDER_STATES.includes(order.status))) return { allowed: true, reason: null }
  return { allowed: false, reason: 'Accept your written service offer before requesting computer setup. You can complete setup before support activation.' }
}

export function normalizeComputerRegistration(payload, profile, staff = false) {
  const permitted = new Set(['action', 'requestId', 'name', 'platform', 'serviceOrderId', ...(staff ? ['organizationId', 'basis', 'scopeEvidence', 'existingDeviceId'] : [])])
  if (Object.keys(payload).some(key => !permitted.has(key))) throw new SupportError('The registration contains unsupported fields.', 400, 'computer_input_invalid')
  const platform = payload.platform
  if (!COMPUTER_PLATFORMS.includes(platform)) throw new SupportError('Choose Windows, macOS, or Linux.', 400, 'computer_input_invalid')
  const basis = staff ? payload.basis : 'service_order'
  if (!['operator', 'service_order'].includes(basis)) throw new SupportError('Choose the enrollment basis.', 400, 'computer_input_invalid')
  const scopeEvidence = basis === 'operator' ? text(payload.scopeEvidence, 'Internal test evidence', 2000, 12) : ''
  if (basis !== 'operator' && payload.scopeEvidence) throw new SupportError('Internal test evidence applies only to operator enrollment.', 400, 'computer_input_invalid')
  if (basis === 'operator' && payload.serviceOrderId) throw new SupportError('An internal test must not be presented as a commercial service order.', 400, 'computer_input_invalid')
  return {
    requestId: id(payload.requestId, 'Registration request'),
    organizationId: id(staff ? payload.organizationId : profile.organization_id, 'Organization'),
    name: text(payload.name, 'Computer name', 100, 2), platform, basis,
    serviceOrderId: basis === 'service_order' ? id(payload.serviceOrderId, 'Accepted service order') : null,
    scopeEvidence, existingDeviceId: staff ? id(payload.existingDeviceId, 'Existing computer', true) : null,
  }
}

export function computerView(enrollment, { organization, orders = [], bindings = [], approvers = [], providerDevices = null, checkedAt = null, profile, now = Date.now() }) {
  const provider = enrollment.status === 'verified' && Array.isArray(providerDevices)
    ? providerDevices.find(device => device.id === enrollment.pc_device_id && device.platform === enrollment.platform) : null
  const connection = {
    state: enrollment.status !== 'verified' ? 'pending' : provider && ['online', 'offline'].includes(provider.status) ? provider.status : 'unavailable',
    checkedAt: enrollment.status === 'verified' ? checkedAt : null,
    lastSeenAt: provider && Number.isFinite(Date.parse(provider.lastSeen || '')) ? new Date(provider.lastSeen).toISOString() : null,
  }
  const candidates = bindings.filter(binding => binding.device_id === enrollment.device_id && binding.organization_id === enrollment.organization_id && binding.pc_device_id === enrollment.pc_device_id && !binding.revoked_at)
  const binding = candidates.length === 1 ? candidates[0] : null
  const support = { state: 'unavailable', runbooks: [], expiresAt: binding?.expires_at || null, internalTest: enrollment.basis === 'operator' }
  if (['paused', 'former'].includes(organization.client_status)) support.state = 'paused'
  else if (binding && (!Number.isFinite(Date.parse(binding.expires_at)) || Date.parse(binding.expires_at) <= now)) support.state = 'expired'
  else if (enrollment.status === 'verified' && binding && approvers.some(actor => actor.id === binding.approved_by && isStaff(actor))) {
    const eligibility = bindingEligibility(binding, { organization, orders, devices: [{ id: enrollment.device_id }] }, now)
    if (eligibility.allowed) {
      support.runbooks = (binding.approved_runbooks || []).filter(runbookId => {
        try { prepareRunbook(runbookId, { runbookConfig: binding.runbook_config || {} }, enrollment.platform); return true } catch { return false }
      })
      if (support.runbooks.length && connection.state === 'online') support.state = 'available'
    }
  }
  return {
    id: enrollment.id, deviceId: enrollment.device_id, name: enrollment.name,
    platform: enrollment.platform, status: enrollment.status, basis: enrollment.basis,
    createdAt: enrollment.created_at, verifiedAt: enrollment.verified_at || null,
    connection, support,
    canDisconnect: enrollment.status !== 'revoked' && (isStaff(profile) || profile?.organization_id === enrollment.organization_id),
  }
}
