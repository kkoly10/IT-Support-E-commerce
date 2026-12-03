import { id, isStaff, json, text, SupportError, supportFailure } from './contracts.js'
import { createPersonalCommandsClient } from '../technician/personal-commands.js'
import { canonical, prepareRunbook } from '../technician/runbooks.js'

function checked(result) { if (result.error) throw result.error; return result.data }
function connectionConfigured() {
  try { createPersonalCommandsClient(); return true } catch { return false }
}
function bindingView(binding) {
  return {
    id: binding.id, organizationId: binding.organization_id, deviceId: binding.device_id,
    pcDeviceId: binding.pc_device_id, approvedRunbooks: binding.approved_runbooks,
    scopeKind: binding.scope_kind, scopeEvidence: binding.scope_evidence,
    approvedAt: binding.approved_at, expiresAt: binding.expires_at, revokedAt: binding.revoked_at,
  }
}

export function createSupportAdminHandlers({ requireUser, getPc = createPersonalCommandsClient, configured = connectionConfigured, now = Date.now, logger = console }) {
  async function handle(request, writing) {
    try {
      if (writing && request.headers.get('origin') && request.headers.get('origin') !== new URL(request.url).origin) throw new SupportError('This request must come from this website.', 403, 'forbidden')
      const auth = await requireUser()
      if (auth.error) return json({ error: auth.error }, auth.status)
      if (auth.profile?.id !== auth.user?.id || !isStaff(auth.profile) || !auth.user?.email_confirmed_at) throw new SupportError('Kocre staff access is required.', 403, 'forbidden')
      const service = auth.service
      if (!writing) {
        const url = new URL(request.url), ticketId = id(url.searchParams.get('ticketId'), 'Ticket', true)
        let query = service.from('technician_jobs').select('id,organization_id,conversation_id,ticket_id,state,phase,attempts,result,updated_at').order('created_at', { ascending: false }).limit(ticketId ? 12 : 50)
        if (ticketId) query = query.eq('ticket_id', ticketId)
        const [jobsResult, bindingsResult] = await Promise.all([
          query, ticketId ? Promise.resolve({ data: [] }) : service.from('support_device_bindings').select('id,organization_id,device_id,pc_device_id,approved_runbooks,scope_kind,scope_evidence,approved_at,expires_at,revoked_at').order('created_at', { ascending: false }).limit(100),
        ])
        const jobs = (checked(jobsResult) || []).map((job) => ({
          id: job.id, organizationId: job.organization_id, conversationId: job.conversation_id, ticketId: job.ticket_id,
          state: job.state, phase: job.phase, attempts: job.attempts, updatedAt: job.updated_at,
          code: job.result?.code || null, customerSummary: job.result?.customerSummary || null,
          evidence: JSON.stringify(job.result?.evidence || {}).length <= 20000 ? job.result?.evidence || null : { detail: 'Detailed evidence is retained in the private operation record.' },
        }))
        const result = { connectionConfigured: configured(), jobs, bindings: (checked(bindingsResult) || []).map(bindingView) }
        if (url.searchParams.get('devices') === 'true' && configured()) {
          try { result.connectedDevices = (await getPc().listDevices()).map((device) => ({ id: device.id, label: device.label, hostname: device.hostname, platform: device.platform, status: device.status })) }
          catch (error) { result.connectionError = /^[A-Z_]+$/.test(error.code || '') ? error.code : 'PC_UNAVAILABLE' }
        }
        return json(result)
      }
      let payload
      try { const raw = await request.text(); if (raw.length > 20000) throw new Error(); payload = JSON.parse(raw) } catch { throw new SupportError('Invalid device authorization request.') }
      if (payload?.action === 'revoke') {
        const bindingId = id(payload.bindingId, 'Device binding')
        const existing = checked(await service.from('support_device_bindings').select('*').eq('id', bindingId).maybeSingle())
        if (!existing) throw new SupportError('Device binding not found.', 404, 'not_found')
        if (existing.revoked_at) return json({ success: true, binding: bindingView(existing) })
        const updated = checked(await service.from('support_device_bindings').update({ revoked_at: new Date(now()).toISOString() }).eq('id', bindingId).is('revoked_at', null).select('*').maybeSingle())
        if (!updated) throw new SupportError('The binding changed. Reload its current status.', 409, 'request_conflict')
        return json({ success: true, binding: bindingView(updated) })
      }
      if (payload?.action !== 'bind') throw new SupportError('Choose a supported device action.')
      const bindingId = id(payload.requestId, 'Authorization request'), organizationId = id(payload.organizationId, 'Organization')
      const deviceId = id(payload.deviceId, 'Kocre device'), pcDeviceId = id(payload.pcDeviceId, 'Personal Commands device')
      const approvedRunbooks = payload.approvedRunbooks
      if (!Array.isArray(approvedRunbooks) || !approvedRunbooks.length || approvedRunbooks.length > 2 || new Set(approvedRunbooks).size !== approvedRunbooks.length || approvedRunbooks.some((value) => !['health_diagnostics', 'managed_file_restore'].includes(value))) throw new SupportError('Choose qualified runbooks for this device.')
      const scopeKind = payload.scopeKind
      if (!['operator', 'service_order'].includes(scopeKind)) throw new SupportError('Record the basis for this support scope.')
      const scopeEvidence = text(payload.scopeEvidence, 'Scope evidence', 2000, 12)
      const expiry = Date.parse(payload.expiresAt)
      if (!Number.isFinite(expiry) || expiry <= now() || expiry > now() + 366 * 86400000) throw new SupportError('Set an authorization expiry within the next year.')
      const serviceOrderId = scopeKind === 'service_order' ? id(payload.serviceOrderId, 'Active service order') : null
      const runbookConfig = payload.runbookConfig || {}
      if (typeof runbookConfig !== 'object' || Array.isArray(runbookConfig) || Object.keys(runbookConfig).some((key) => key !== 'managed_file_restore')) throw new SupportError('The runbook configuration is invalid.')
      const row = { id: bindingId, organization_id: organizationId, device_id: deviceId, pc_device_id: pcDeviceId, approved_runbooks: [...approvedRunbooks].sort(), runbook_config: runbookConfig, scope_kind: scopeKind, service_order_id: serviceOrderId, scope_evidence: scopeEvidence, approved_by: auth.user.id, expires_at: new Date(expiry).toISOString() }
      const existing = checked(await service.from('support_device_bindings').select('*').eq('id', bindingId).maybeSingle())
      if (existing) {
        const comparable = { ...existing, expires_at: new Date(existing.expires_at).toISOString() }
        if (Object.entries(row).some(([key, value]) => canonical(comparable[key]) !== canonical(value))) throw new SupportError('This authorization identifier was already used with different details.', 409, 'request_conflict')
        return json({ success: true, binding: bindingView(existing) })
      }
      const device = checked(await service.from('devices').select('id,organization_id').eq('id', deviceId).maybeSingle())
      if (!device || device.organization_id !== organizationId) throw new SupportError('The device does not belong to this organization.', 403, 'forbidden')
      if (!configured()) throw new SupportError('Configure the server’s Personal Commands connection before binding a device.', 409, 'connection_not_configured')
      const pc = getPc(), devices = await pc.listDevices(), providerDevice = devices.find((item) => item.id === pcDeviceId)
      if (!providerDevice || providerDevice.status !== 'online') throw new SupportError('The exact Personal Commands device must be online for enrollment verification.', 409, 'device_unavailable')
      const catalog = await pc.capabilities(pcDeviceId)
      if (catalog.device.id !== pcDeviceId || catalog.catalogSource !== 'DEVICE_ANNOUNCEMENT') throw new SupportError('The device identity could not be verified.', 409, 'device_unverified')
      for (const runbookId of approvedRunbooks) {
        let runbook
        try { runbook = prepareRunbook(runbookId, { runbookConfig }, providerDevice.platform) }
        catch { throw new SupportError('The exact managed-file configuration, content hash, byte count or path is invalid.') }
        if (runbook.requiredTools.some((name) => !catalog.tools.some((tool) => tool.name === name && tool.availability?.supported !== false))) throw new SupportError('The device does not expose every required runbook capability.', 409, 'capability_unavailable')
      }
      const saved = checked(await service.from('support_device_bindings').insert(row).select('*').single())
      return json({ success: true, binding: bindingView(saved) })
    } catch (error) {
      const safe = supportFailure(error)
      if (safe.status >= 500) logger.error?.('support_admin_failed', { code: error?.code || 'request_failed' })
      return json({ error: safe.message, code: safe.code }, safe.status)
    }
  }
  return { GET: (request) => handle(request, false), POST: (request) => handle(request, true) }
}
