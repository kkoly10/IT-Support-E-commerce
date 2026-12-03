// Bounded, explicitly authorized operator qualification. No browser approval
// is claimed. No endpoint command, repair, commercial activation or renewal is
// performed. The exact saved request is the only approval this script can send.
//
// KOCRE_AUTOMATIC_QA_DIR=/private/managed-enrollment-20261203/customer \
//   node scripts/qualify-automatic-enrollment-operator.mjs authorize|inspect
//
// Reads ../integration-credentials.json privately. Uses the existing authorized
// Supabase CLI login to obtain a server credential in memory. Never prints it.
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { AUTOMATIC_QA, validateAutomaticQaState } from './qualify-automatic-enrollment-customer.mjs'
import { createComputerSetupManager, SETUP_FIELDS, DIAGNOSTIC_FIELDS } from '../lib/computer-setup.js'
import { createPersonalCommandsEnrollmentClient, DIAGNOSTIC_POLICY } from '../lib/technician/personal-commands-enrollment.js'

export const OPERATOR_QA = Object.freeze({ task: 'kocre-managed-enrollment-20261203',
  actorId: 'b15d8d24-3c0e-4044-853d-291cd0c71627', actorName: 'Komlan Kouhiko', actorRole: 'admin',
  enrollmentId: '9f1111e8-6528-4c67-9540-e0182ae88dc5', deviceId: 'da1b2249-060c-46bd-a53f-8ff0a3fa85ba',
  pcDeviceId: '7e3eb599-9aef-4b4c-8a62-efac91835e19',
  policyId: DIAGNOSTIC_POLICY, lifetimeMs: 24 * 60 * 60 * 1000 })
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const hash = /^[a-f0-9]{64}$/
const iso = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value) && Number.isFinite(Date.parse(value))
class OperatorFailure extends Error { constructor(code) { super(code); this.code = code } }
function need(condition, code) { if (!condition) throw new OperatorFailure(code) }
function keys(value, expected) { return value && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort()) }
function checked(result) { need(!result.error, 'operator_database_read_or_rpc_unconfirmed'); return result.data }

export function operatorEvidence(state) {
  return `Authorized by Komlan Kouhiko in this Kocre IT ChatGPT task on 2026-12-03 for the isolated macOS runtime qualification. Organization ${AUTOMATIC_QA.organizationId}; enrollment ${state.enrollmentId}; Kocre device ${state.deviceId}. Internal-test operator scope: system.health and system.info only through kocre-health-diagnostics-v1, for at most 24 hours. This records the explicit task authorization, not a browser approval or commercial support-readiness attestation.`
}
export function validateOperatorCredentials(value, now = Date.now()) {
  need(keys(value, ['version', 'task', 'origin', 'integrationId', 'token', 'enrollmentSecret', 'expiresAt', 'operationId'])
    && value.version === 1 && value.task === OPERATOR_QA.task && value.origin === AUTOMATIC_QA.hubOrigin
    && value.integrationId === AUTOMATIC_QA.integrationId && /^pci_v1_[A-Za-z0-9_-]{43}$/.test(value.token || '')
    && /^[A-Za-z0-9_-]{43}$/.test(value.enrollmentSecret || '') && uuid.test(value.operationId || '')
    && iso(value.expiresAt) && Date.parse(value.expiresAt) > now, 'operator_integration_credential_identity_or_expiry_invalid')
  // Enrollment HMAC material is not needed for authorization and is not passed
  // into the manager, the environment, the saved intent or the evidence report.
  return { origin: value.origin, integrationId: value.integrationId, token: value.token,
    expiresAt: value.expiresAt, operationId: value.operationId }
}
export function newOperatorRequest(state, credentials, pcDeviceId, expectedRevision, now = Date.now(), requestId = randomUUID()) {
  return { version: 1, task: OPERATOR_QA.task, project: AUTOMATIC_QA.project,
    actorId: OPERATOR_QA.actorId, actorName: OPERATOR_QA.actorName, actorRole: OPERATOR_QA.actorRole,
    customerId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId, orderId: AUTOMATIC_QA.orderId,
    enrollmentId: state.enrollmentId, deviceId: state.deviceId, pcDeviceId,
    integrationId: AUTOMATIC_QA.integrationId, origin: AUTOMATIC_QA.hubOrigin,
    credentialOperationId: credentials.operationId, requestId, policyId: DIAGNOSTIC_POLICY,
    scopeKind: 'operator', scopeEvidence: operatorEvidence(state), expectedRevision,
    createdAt: new Date(now).toISOString(), intentExpiresAt: new Date(now + OPERATOR_QA.lifetimeMs).toISOString() }
}
export function validateOperatorRequest(value, state, credentials, pcDeviceId) {
  need(uuid.test(value?.requestId || '') && iso(value.createdAt) && iso(value.intentExpiresAt)
    && Date.parse(value.intentExpiresAt) - Date.parse(value.createdAt) === OPERATOR_QA.lifetimeMs
    && value.expectedRevision === 0 && uuid.test(pcDeviceId || ''), 'operator_saved_request_invalid')
  const expected = newOperatorRequest(state, credentials, pcDeviceId, value.expectedRevision, Date.parse(value.createdAt), value.requestId)
  need(keys(value, Object.keys(expected)) && Object.keys(expected).every(key => value[key] === expected[key]), 'operator_saved_request_identity_changed')
  return value
}

export function validateOperatorSnapshot(snapshot, state) {
  validateAutomaticQaState(state)
  need(state.enrollmentId === OPERATOR_QA.enrollmentId && state.deviceId === OPERATOR_QA.deviceId, 'exact_live_qa_identity_required')
  const { actor, customer, organization, order, enrollment: e, operation: s, device } = snapshot
  need(actor?.id === OPERATOR_QA.actorId && actor.full_name === OPERATOR_QA.actorName && actor.role === OPERATOR_QA.actorRole, 'actual_operator_profile_changed')
  need(customer?.id === AUTOMATIC_QA.userId && customer.role === 'client' && customer.organization_id === AUTOMATIC_QA.organizationId, 'ordinary_customer_profile_changed')
  need(organization?.id === AUTOMATIC_QA.organizationId && organization.is_internal_test === true
    && organization.client_status === 'active' && organization.support_ready === false, 'internal_qa_account_scope_changed')
  need(order?.id === AUTOMATIC_QA.orderId && order.organization_id === AUTOMATIC_QA.organizationId
    && order.status === 'active' && order.is_internal_test === true && order.activation_mode === 'acceptance'
    && order.accepted_by === AUTOMATIC_QA.userId && order.authorized_signer_user_id === AUTOMATIC_QA.userId
    && !order.setup_completed_at && !order.payment_verified_at && !order.agreement_verified_at, 'accepted_qa_order_scope_changed')
  need(e?.id === state.enrollmentId && e.organization_id === AUTOMATIC_QA.organizationId
    && e.device_id === state.deviceId && e.requested_by === AUTOMATIC_QA.userId
    && e.id === state.registrationRequest.requestId && e.name === AUTOMATIC_QA.name && e.platform === 'darwin'
    && e.basis === 'service_order' && e.service_order_id === AUTOMATIC_QA.orderId && e.status === 'verified'
    && e.verification_source === 'hub_enrollment' && e.verified_by === null && iso(e.verified_at)
    && e.revoked_at === null && e.pc_device_id === OPERATOR_QA.pcDeviceId, 'verified_customer_enrollment_changed')
  need(device?.id === state.deviceId && device.organization_id === AUTOMATIC_QA.organizationId, 'kocre_device_owner_changed')
  need(s?.enrollment_id === e.id && s.organization_id === e.organization_id && s.integration_id === AUTOMATIC_QA.integrationId
    && s.desired_state === 'active' && s.phase === 'consumed' && hash.test(s.invitation_hash || '')
    && uuid.test(s.request_id || '') && (!state.setupRequest || s.request_id === state.setupRequest.requestId)
    && Number.isInteger(s.provider_revision) && s.provider_revision >= 0
    && s.provider_status?.phase === 'consumed' && s.provider_status?.device?.id === e.pc_device_id,
  'managed_setup_proof_changed')
  const proof = e.verification_receipt
  need(proof?.organizationId === e.organization_id && proof.enrollmentId === e.id && proof.deviceId === e.pc_device_id
    && proof.integrationId === s.integration_id && proof.invitationHash === s.invitation_hash, 'hub_verification_provenance_changed')
  need(Array.isArray(snapshot.authorizations) && snapshot.authorizations.length <= 1
    && Array.isArray(snapshot.bindings) && snapshot.bindings.length <= 1, 'existing_diagnostic_scope_requires_review')
  return snapshot
}
export function operatorAuthorizationDecision({ request, authorization, bindings, status, now = Date.now() }) {
  need(status.phase === 'consumed' && ['online', 'offline'].includes(status.device?.status) && status.grant.revokedAt === null,
    'managed_runtime_identity_unavailable_or_revoked')
  if (!request) {
    need(!authorization && bindings.length === 0 && status.grant.revision === 0 && status.grant.active === false
      && status.grant.policyId === null && status.grant.expiresAt === null, 'existing_diagnostic_scope_requires_review')
    return 'new'
  }
  if (!authorization) {
    need(Date.parse(request.intentExpiresAt) > now, 'operator_intent_expired_no_renewal')
    need(bindings.length === 0 && status.grant.revision === request.expectedRevision && status.grant.active === false
      && status.grant.policyId === null && status.grant.expiresAt === null, 'unmatched_provider_grant_requires_review')
    return 'authorize'
  }
  const a = authorization
  need(a.id === request.requestId && a.enrollment_id === request.enrollmentId && a.organization_id === request.organizationId
    && a.requested_by === request.actorId && a.scope_kind === 'operator' && a.service_order_id === null
    && a.scope_evidence === request.scopeEvidence && a.policy_id === DIAGNOSTIC_POLICY
    && a.expected_revision === request.expectedRevision, 'saved_operator_authorization_changed')
  need(a.cancelled_at === null && a.closure_reason === null, 'operator_authorization_closed_no_renewal')
  need(iso(a.expires_at) && iso(a.created_at) && Date.parse(a.expires_at) > now
    && Date.parse(a.expires_at) - Date.parse(a.created_at) <= OPERATOR_QA.lifetimeMs, 'operator_authorization_expired_no_renewal')
  const matchingGrant = status.grant.active === true && status.grant.policyId === DIAGNOSTIC_POLICY
    && status.grant.revision === a.expected_revision + 1 && status.grant.expiresAt === Date.parse(a.expires_at)
  if (!a.confirmed_at) {
    need(a.binding_id === null && bindings.length === 0, 'unconfirmed_operator_binding_conflict')
    need(matchingGrant || status.grant.revision === a.expected_revision && !status.grant.active
      && status.grant.policyId === null && status.grant.expiresAt === null, 'operator_provider_revision_conflict')
    return 'authorize'
  }
  const b = bindings[0]
  need(matchingGrant && iso(a.confirmed_at) && bindings.length === 1 && b.id === a.binding_id
    && b.organization_id === request.organizationId && b.device_id === request.deviceId && b.pc_device_id === request.pcDeviceId
    && b.provider_kind === 'integration' && b.provider_enrollment_id === request.enrollmentId
    && b.provider_integration_id === request.integrationId && b.provider_grant_revision === status.grant.revision
    && b.approved_by === request.actorId && b.scope_kind === 'operator' && b.service_order_id === null
    && b.scope_evidence === request.scopeEvidence && b.revoked_at === null && Date.parse(b.expires_at) === status.grant.expiresAt
    && JSON.stringify(b.approved_runbooks) === '["health_diagnostics"]' && keys(b.runbook_config, []),
  'confirmed_operator_binding_or_grant_changed')
  return 'confirmed'
}

// Only status and this exact grant operation are exposed to the manager. A
// concurrent different approval cannot cause this script to grant a newer
// provider revision, overwrite another scope, or authorize another target.
export function boundedOperatorProvider(pc, request, credentialExpiresAt, now = Date.now) {
  return Object.freeze({ origin: pc.origin, integrationId: pc.integrationId,
    async status(input) {
      need(input.organizationId === request.organizationId && input.enrollmentId === request.enrollmentId, 'operator_status_target_changed')
      const status = await pc.status(input)
      need(status.device?.id === request.pcDeviceId && status.phase === 'consumed' && ['online', 'offline'].includes(status.device.status), 'operator_hub_identity_changed')
      return status
    },
    async grant(input) {
      need(input.organizationId === request.organizationId && input.enrollmentId === request.enrollmentId
        && input.deviceId === request.pcDeviceId && input.requestId === request.requestId && input.policyId === DIAGNOSTIC_POLICY
        && input.expectedRevision === request.expectedRevision && Number.isSafeInteger(input.expiresAt)
        && input.expiresAt > now() && input.expiresAt <= now() + OPERATOR_QA.lifetimeMs + 30000
        && input.expiresAt <= Date.parse(credentialExpiresAt), 'operator_grant_outside_saved_scope')
      return pc.grant(input)
    },
  })
}

export async function validatePrivatePath(filename, kind = 'file', { optional = false } = {}) {
  need(path.isAbsolute(filename) && path.resolve(filename) === filename, 'operator_private_path_alias')
  let stat
  try { stat = await lstat(filename) } catch (error) { if (optional && error.code === 'ENOENT') return false; throw error }
  need(!stat.isSymbolicLink() && await realpath(filename) === filename && stat.uid === process.getuid()
    && (stat.mode & 0o777) === (kind === 'directory' ? 0o700 : 0o600)
    && (kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), 'operator_private_path_owner_mode_or_alias_invalid')
  return true
}
async function readPrivate(filename, optional = false) {
  return await validatePrivatePath(filename, 'file', { optional }) ? JSON.parse(await readFile(filename, 'utf8')) : null
}
async function writePrivate(filename, data, { createOnly = false } = {}) {
  await validatePrivatePath(path.dirname(filename), 'directory')
  if (!createOnly) await validatePrivatePath(filename, 'file', { optional: true })
  const temporary = createOnly ? filename : `${filename}.${randomUUID()}.tmp`
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { await file.writeFile(JSON.stringify(data, null, 2) + '\n'); await file.sync() } finally { await file.close() }
  if (!createOnly) await rename(temporary, filename)
  const directory = await open(path.dirname(filename), constants.O_RDONLY)
  try { await directory.sync() } finally { await directory.close() }
}
async function lock(filename) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { await writePrivate(filename, { task: OPERATOR_QA.task, host: hostname(), pid: process.pid }, { createOnly: true }); return () => unlink(filename) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      const prior = await readPrivate(filename)
      need(prior.task === OPERATOR_QA.task && prior.host === hostname() && Number.isSafeInteger(prior.pid) && prior.pid > 0, 'operator_lock_unrecognized')
      let running = true
      try { process.kill(prior.pid, 0) } catch (probe) { if (probe.code === 'ESRCH') running = false }
      need(!running, 'operator_qualification_already_running'); await unlink(filename)
    }
  }
  throw new OperatorFailure('operator_lock_unavailable')
}
async function authorizedService() {
  const result = spawnSync(process.env.KOCRE_SUPABASE_CLI || '/opt/homebrew/bin/supabase',
    ['projects', 'api-keys', '--project-ref', AUTOMATIC_QA.project, '--output', 'json'],
    { encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  need(result.status === 0 && !result.error, 'authorized_project_cli_unavailable')
  const parsed = JSON.parse(result.stdout), rows = Array.isArray(parsed) ? parsed : parsed.api_keys || parsed.data
  need(Array.isArray(rows), 'authorized_project_key_shape_invalid')
  const key = rows.find(row => row.name === 'service_role')?.api_key
  need(typeof key === 'string' && key.split('.').length === 3, 'authorized_server_role_key_unavailable')
  const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'))
  need(claims.role === 'service_role' && claims.ref === AUTOMATIC_QA.project && claims.exp * 1000 > Date.now(), 'authorized_server_role_project_mismatch')
  const { createClient } = await import('@supabase/supabase-js')
  const origin = `https://${AUTOMATIC_QA.project}.supabase.co`
  return createClient(origin, key, { auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init = {}) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      need(url.origin === origin && url.pathname.startsWith('/rest/v1/'), 'operator_database_endpoint_changed')
      const signals = [AbortSignal.timeout(20000), ...(init.signal ? [init.signal] : [])]
      return fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any(signals) })
    } },
  })
}
async function readSnapshot(service, state) {
  const queries = {
    actor: service.from('profiles').select('id,full_name,role').eq('id', OPERATOR_QA.actorId).maybeSingle(),
    customer: service.from('profiles').select('id,role,organization_id').eq('id', AUTOMATIC_QA.userId).maybeSingle(),
    organization: service.from('organizations').select('id,client_status,is_internal_test,support_ready').eq('id', AUTOMATIC_QA.organizationId).maybeSingle(),
    order: service.from('service_orders').select('id,organization_id,status,is_internal_test,activation_mode,accepted_by,authorized_signer_user_id,setup_completed_at,payment_verified_at,agreement_verified_at').eq('id', AUTOMATIC_QA.orderId).maybeSingle(),
    enrollment: service.from('computer_enrollments').select('id,organization_id,device_id,pc_device_id,requested_by,name,platform,basis,service_order_id,status,verified_by,verified_at,verification_source,verification_receipt,revoked_at').eq('id', state.enrollmentId).maybeSingle(),
    operation: service.from('computer_setup_operations').select(SETUP_FIELDS).eq('enrollment_id', state.enrollmentId).maybeSingle(),
    device: service.from('devices').select('id,organization_id').eq('id', state.deviceId).maybeSingle(),
    authorizations: service.from('computer_diagnostic_authorizations').select(DIAGNOSTIC_FIELDS).eq('enrollment_id', state.enrollmentId).limit(3),
    bindings: service.from('support_device_bindings').select('*').eq('organization_id', AUTOMATIC_QA.organizationId).eq('device_id', state.deviceId).is('revoked_at', null).limit(3),
  }
  const results = await Promise.all(Object.entries(queries).map(async ([key, query]) => [key, checked(await query)]))
  return validateOperatorSnapshot(Object.fromEntries(results), state)
}
async function providerStatus(pc, snapshot) {
  const { enrollment: e, operation: s } = snapshot
  const status = await pc.status({ organizationId: e.organization_id, enrollmentId: e.id,
    requestId: s.request_id, invitationHash: s.invitation_hash, platform: e.platform,
    label: Array.from(e.name).slice(0, 40).join(''), expiresAt: Date.parse(s.invitation_expires_at) })
  need(status.phase === 'consumed' && status.device?.id === e.pc_device_id && status.device.platform === e.platform
    && status.grant.revision >= s.provider_revision, 'live_hub_proof_changed')
  return status
}

export async function main(mode = process.argv[2] || 'authorize') {
  let request, state, root, release, stage = 'private_preflight', mutationAttempted = false
  try {
    need(['authorize', 'inspect'].includes(mode), 'choose_authorize_or_inspect')
    const customerDirectory = process.env.KOCRE_AUTOMATIC_QA_DIR
    need(typeof customerDirectory === 'string' && path.isAbsolute(customerDirectory) && path.basename(customerDirectory) === 'customer', 'private_customer_directory_required')
    root = path.dirname(customerDirectory)
    await validatePrivatePath(root, 'directory'); await validatePrivatePath(customerDirectory, 'directory')
    release = await lock(path.join(root, 'operator-qualification.lock'))
    state = validateAutomaticQaState(await readPrivate(path.join(customerDirectory, 'private-state.json')))
    need(uuid.test(state.enrollmentId || '') && uuid.test(state.deviceId || ''), 'ordinary_customer_verify_must_complete_first')
    need(!state.pendingRequest, 'ordinary_customer_request_still_pending')
    const credentials = validateOperatorCredentials(await readPrivate(path.join(root, 'integration-credentials.json')))
    const pc = createPersonalCommandsEnrollmentClient({ origin: credentials.origin, integrationId: credentials.integrationId, token: credentials.token })
    const requestPath = path.join(root, 'operator-request.json')
    request = await readPrivate(requestPath, true)
    stage = 'live_identity_and_scope'
    const service = await authorizedService()
    let snapshot = await readSnapshot(service, state), status = await providerStatus(pc, snapshot)
    if (request) validateOperatorRequest(request, state, credentials, snapshot.enrollment.pc_device_id)
    let decision = operatorAuthorizationDecision({ request, authorization: snapshot.authorizations[0], bindings: snapshot.bindings, status })
    if (mode === 'authorize' && decision === 'new') {
      need(Date.parse(credentials.expiresAt) > Date.now() + OPERATOR_QA.lifetimeMs + 60000, 'integration_credential_too_short_for_new_scope')
      request = newOperatorRequest(state, credentials, snapshot.enrollment.pc_device_id, status.grant.revision)
      validateOperatorRequest(request, state, credentials, snapshot.enrollment.pc_device_id)
      await writePrivate(requestPath, request, { createOnly: true }) // Persisted BEFORE any authorization mutation.
      decision = 'authorize'
    }
    if (mode === 'authorize' && decision === 'authorize') {
      stage = 'saved_operator_authorization'
      const scopedPc = boundedOperatorProvider(pc, request, credentials.expiresAt)
      const manager = createComputerSetupManager({ service, getPc: () => scopedPc })
      mutationAttempted = true
      await manager.authorize(OPERATOR_QA.actorId, snapshot.enrollment, request.requestId, request.scopeEvidence)
      stage = 'independent_readback'
      snapshot = await readSnapshot(service, state); status = await providerStatus(pc, snapshot)
      decision = operatorAuthorizationDecision({ request, authorization: snapshot.authorizations[0], bindings: snapshot.bindings, status })
      need(decision === 'confirmed', 'operator_authorization_readback_unconfirmed')
    }
    let capabilityTools = []
    if (decision === 'confirmed' && status.device.status === 'online') {
      stage = 'health_capability_readback'
      const catalog = await pc.forBinding(snapshot.bindings[0]).capabilities(snapshot.enrollment.pc_device_id)
      capabilityTools = catalog.tools.filter(tool => tool.availability?.supported !== false).map(tool => tool.name).sort()
      need(JSON.stringify(capabilityTools) === '["system.health","system.info"]'
        && ['online', 'offline'].includes(catalog.device?.status), 'approved_health_capability_not_ready')
    }
    const authorization = snapshot.authorizations[0]
    const report = { task: OPERATOR_QA.task, mode, result: decision === 'confirmed' ? 'confirmed' : 'inspected_no_approval',
      actorId: OPERATOR_QA.actorId, organizationId: AUTOMATIC_QA.organizationId, enrollmentId: state.enrollmentId,
      deviceId: state.deviceId, pcDeviceId: snapshot.enrollment.pc_device_id, requestId: request?.requestId || null,
      policyId: DIAGNOSTIC_POLICY, scopeKind: 'operator', approvedRunbooks: ['health_diagnostics'],
      bindingId: authorization?.binding_id || null, confirmedAt: authorization?.confirmed_at || null,
      grantRevision: status.grant.revision, grantExpiresAt: status.grant.expiresAt ? new Date(status.grant.expiresAt).toISOString() : null,
      confirmed: decision === 'confirmed', readOnlyReplay: !mutationAttempted, capabilityTools,
      connectionState: status.device.status, onlineRuntimeStillRequiredForExecution: status.device.status !== 'online',
      capabilityCheck: capabilityTools.length ? 'confirmed_catalog' : 'awaiting_runtime_probe',
      authorizationBasis: 'explicit_Komlan_ChatGPT_task', commercialSupportReady: false,
      endpointCommandDispatched: false, browserApprovalClaimed: false, completedAt: new Date().toISOString() }
    await writePrivate(path.join(root, `operator-${mode}-report.json`), report)
    console.log(JSON.stringify(report))
    return report
  } catch (error) {
    const report = { task: OPERATOR_QA.task, result: mutationAttempted ? 'authorization_outcome_requires_reconciliation' : 'blocked_before_authorization', stage,
      code: error instanceof OperatorFailure ? error.code : 'operator_qualification_failed_raw_output_withheld',
      actorId: OPERATOR_QA.actorId, organizationId: AUTOMATIC_QA.organizationId,
      enrollmentId: uuid.test(state?.enrollmentId || '') ? state.enrollmentId : null,
      requestId: uuid.test(request?.requestId || '') ? request.requestId : null,
      originalRequestMustBeRetained: true, rawKeysAndErrorsWithheld: true }
    if (root && release) await writePrivate(path.join(root, 'operator-failure.json'), report).catch(() => {})
    console.error(JSON.stringify(report)); process.exitCode = 1
    return report
  } finally { if (release) await release().catch(() => {}) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()
