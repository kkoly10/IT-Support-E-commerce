// One ordinary-customer Atlas message, one exact approved QA computer, and
// independent correlation to the real worker and native diagnostic receipts.
// This script never grants scope, calls a device, drains the worker manually,
// changes support readiness, exports a browser session, or creates a second
// customer request to recover an uncertain first delivery.
//
// KOCRE_ACTIVATION_QA_DIR=/private/existing-activation-fixture
// KOCRE_AUTOMATIC_QA_DIR=/private/managed-enrollment/customer
// KOCRE_PC_RUNTIME_QA_DIR=/private/managed-enrollment/runtime
// node scripts/qualify-automatic-enrollment-atlas.mjs submit|inspect
//
// Start the bounded PC diagnostics server, run the customer qualifier's verify
// mode to refresh Kocre's 60-second cached connection proof, then submit promptly
// within the server's 125-second work window. This helper does not reconcile.
// The existing
// saved-draft UI carries the pinned local device ID into the normal message
// form, including on the first conversation before a device dropdown exists.
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { AUTOMATIC_QA, validateActivationFixture, validateAutomaticQaState } from './qualify-automatic-enrollment-customer.mjs'
import { OPERATOR_QA, validatePrivatePath, validateOperatorRequest, validateOperatorSnapshot, operatorAuthorizationDecision } from './qualify-automatic-enrollment-operator.mjs'
import { SETUP_FIELDS, DIAGNOSTIC_FIELDS } from '../lib/computer-setup.js'
import { eligibleBindings } from '../lib/support/context.js'
import { requestsHuman } from '../lib/support/contracts.js'

export const ATLAS_QA = Object.freeze({
  version: 1, task: 'kocre-automatic-enrollment-atlas-20261203',
  enrollmentId: '9f1111e8-6528-4c67-9540-e0182ae88dc5',
  deviceId: 'da1b2249-060c-46bd-a53f-8ff0a3fa85ba',
  pcDeviceId: '7e3eb599-9aef-4b4c-8a62-efac91835e19',
  bindingId: '8d51b927-180d-41dd-9b4b-e240c0593ebe',
  grantRevision: 1, grantExpiresAt: '2026-12-04T08:23:36.126Z',
  message: '[QA automatic enrollment] Please run the approved current system health and system inventory checks on Automatic enrollment QA — Mac runtime and report the observed results.',
  summary: 'The selected computer responded to fresh health and system checks. These checks alone do not establish that the reported issue is resolved.',
  tools: Object.freeze(['system.health', 'system.info']),
})
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const hash = /^[a-f0-9]{64}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
export const canonical = value => JSON.stringify(value, (_key, item) => object(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
export const canonicalResultSha256 = value => createHash('sha256').update(canonical(value)).digest('hex')
const sha = value => createHash('sha256').update(value).digest('hex')
class AtlasFailure extends Error { constructor(code) { super(code); this.code = code } }
function need(condition, code) { if (!condition) throw new AtlasFailure(code) }
function checked(result) { need(!result.error, 'atlas_database_read_unconfirmed'); return result.data }
const privateStateName = 'atlas-private-state.json'
const uiRoot = 'kocre:support:' + AUTOMATIC_QA.userId + ':new'

export function newAtlasState(now = new Date().toISOString()) {
  return { version: 1, task: ATLAS_QA.task, userId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId,
    enrollmentId: ATLAS_QA.enrollmentId, deviceId: ATLAS_QA.deviceId, pcDeviceId: ATLAS_QA.pcDeviceId,
    request: null, conversationId: null, acceptedMessageId: null, bindingId: null, jobId: null, nativeAttemptId: null,
    createdAt: now, updatedAt: now, firstDeliveryAt: null, completedAt: null }
}
export function validateAtlasRequest(request) {
  need(exact(request, ['conversationId', 'ticketId', 'message', 'requestedAction', 'deviceId', 'clientMessageId'])
    && request.conversationId === null && request.ticketId === null && request.requestedAction === null
    && request.message === ATLAS_QA.message && request.deviceId === ATLAS_QA.deviceId
    && uuid.test(request.clientMessageId || '') && !requestsHuman(request.message), 'atlas_customer_payload_changed')
  return request
}
export function validateAtlasState(state) {
  const template = newAtlasState()
  need(exact(state, Object.keys(template)), 'atlas_saved_state_shape_invalid')
  for (const key of ['version', 'task', 'userId', 'organizationId', 'enrollmentId', 'deviceId', 'pcDeviceId']) {
    need(state[key] === template[key], 'atlas_saved_state_identity_changed')
  }
  for (const key of ['conversationId', 'acceptedMessageId', 'bindingId', 'jobId', 'nativeAttemptId']) {
    need(state[key] === null || uuid.test(state[key]), 'atlas_saved_identifier_invalid')
  }
  for (const key of ['createdAt', 'updatedAt']) need(typeof state[key] === 'string' && Number.isFinite(Date.parse(state[key])), 'atlas_saved_timestamp_invalid')
  for (const key of ['firstDeliveryAt', 'completedAt']) need(state[key] === null || typeof state[key] === 'string' && Number.isFinite(Date.parse(state[key])), 'atlas_saved_timestamp_invalid')
  if (state.request) validateAtlasRequest(state.request)
  need(!state.conversationId || state.request && state.acceptedMessageId, 'atlas_saved_receipt_incomplete')
  need(!state.acceptedMessageId || state.conversationId, 'atlas_saved_receipt_incomplete')
  need(!state.completedAt || state.request && state.jobId && state.nativeAttemptId && state.bindingId, 'atlas_saved_completion_incomplete')
  return state
}
export function uiDeliveryState(request) {
  validateAtlasRequest(request)
  const { clientMessageId: _id, ...payload } = request
  return { path: '/api/support/messages', identity: canonical(payload), payload: request }
}

const readTables = new Set(['profiles', 'organizations', 'service_orders', 'computer_enrollments', 'computer_setup_operations',
  'computer_diagnostic_authorizations', 'devices', 'support_device_bindings', 'ticket_messages', 'support_conversations',
  'technician_jobs', 'technician_operations', 'tickets'])
export function assertReadOnlyDatabaseRequest(input, init = {}) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  const method = String(init.method || input?.method || 'GET').toUpperCase()
  need(url.origin === 'https://' + AUTOMATIC_QA.project + '.supabase.co'
    && ['GET', 'HEAD'].includes(method) && !init.body
    && url.pathname.startsWith('/rest/v1/') && readTables.has(url.pathname.slice('/rest/v1/'.length)),
  'atlas_database_mutation_or_target_denied')
  return url
}
async function readOnlyService(rememberSecret) {
  const command = spawnSync(process.env.KOCRE_SUPABASE_CLI || '/opt/homebrew/bin/supabase',
    ['projects', 'api-keys', '--project-ref', AUTOMATIC_QA.project, '--output', 'json'],
    { encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  need(command.status === 0 && !command.error, 'atlas_authorized_project_cli_unavailable')
  const parsed = JSON.parse(command.stdout), rows = Array.isArray(parsed) ? parsed : parsed.api_keys || parsed.data
  need(Array.isArray(rows), 'atlas_authorized_project_key_shape_invalid')
  const key = rows.find(row => row.name === 'service_role')?.api_key
  need(typeof key === 'string' && key.split('.').length === 3, 'atlas_authorized_readback_key_unavailable')
  const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'))
  need(claims.role === 'service_role' && claims.ref === AUTOMATIC_QA.project && claims.exp * 1000 > Date.now(), 'atlas_readback_project_mismatch')
  rememberSecret(key)
  const { createClient } = await import('@supabase/supabase-js')
  return createClient('https://' + AUTOMATIC_QA.project + '.supabase.co', key,
    { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (input, init = {}) => {
      assertReadOnlyDatabaseRequest(input, init)
      return fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(20000), ...(init.signal ? [init.signal] : [])]) })
    } } })
}
async function privateJson(filename, optional = false) {
  if (!await validatePrivatePath(filename, 'file', { optional })) return null
  need((await lstat(filename)).size <= 2 * 1024 * 1024, 'atlas_private_file_too_large')
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { return JSON.parse(await handle.readFile('utf8')) } finally { await handle.close() }
}
async function durableJson(filename, value, createOnly = false) {
  await validatePrivatePath(path.dirname(filename), 'directory')
  if (!createOnly) await validatePrivatePath(filename, 'file', { optional: true })
  const temporary = createOnly ? filename : filename + '.' + randomUUID() + '.tmp'
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync() } finally { await handle.close() }
  if (!createOnly) await rename(temporary, filename)
  const directory = await open(path.dirname(filename), constants.O_RDONLY)
  try { await directory.sync() } finally { await directory.close() }
}
async function acquireLock(filename) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await durableJson(filename, { task: ATLAS_QA.task, host: hostname(), pid: process.pid }, true)
      return async () => unlink(filename)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const previous = await privateJson(filename)
      need(previous.task === ATLAS_QA.task && previous.host === hostname() && Number.isSafeInteger(previous.pid) && previous.pid > 0, 'atlas_lock_unrecognized')
      let alive = true
      try { process.kill(previous.pid, 0) } catch (probe) { if (probe.code === 'ESRCH') alive = false }
      need(!alive, 'atlas_qualification_already_running')
      await unlink(filename)
    }
  }
  throw new AtlasFailure('atlas_lock_unavailable')
}
async function bounded(promise, milliseconds = 8000) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new AtlasFailure('atlas_cleanup_timeout')), milliseconds) })]) }
  finally { clearTimeout(timer) }
}

async function readEligibility(service, customer, request, savedBindingId) {
  const reads = {
    actor: service.from('profiles').select('id,full_name,role').eq('id', OPERATOR_QA.actorId).maybeSingle(),
    customer: service.from('profiles').select('id,role,organization_id').eq('id', AUTOMATIC_QA.userId).maybeSingle(),
    organization: service.from('organizations').select('id,client_status,is_internal_test,support_ready').eq('id', AUTOMATIC_QA.organizationId).maybeSingle(),
    orders: service.from('service_orders').select('id,organization_id,status,is_internal_test,activation_mode,accepted_by,authorized_signer_user_id,setup_completed_at,payment_verified_at,agreement_verified_at').eq('organization_id', AUTOMATIC_QA.organizationId).limit(101),
    enrollment: service.from('computer_enrollments').select('id,organization_id,device_id,pc_device_id,requested_by,name,platform,basis,service_order_id,status,verified_by,verified_at,verification_source,verification_receipt,revoked_at').eq('id', ATLAS_QA.enrollmentId).maybeSingle(),
    operation: service.from('computer_setup_operations').select(SETUP_FIELDS).eq('enrollment_id', ATLAS_QA.enrollmentId).maybeSingle(),
    devices: service.from('devices').select('id,organization_id,name,hostname,support_status').eq('organization_id', AUTOMATIC_QA.organizationId).limit(101),
    authorizations: service.from('computer_diagnostic_authorizations').select(DIAGNOSTIC_FIELDS).eq('enrollment_id', ATLAS_QA.enrollmentId).limit(3),
    allBindings: service.from('support_device_bindings').select('*').eq('organization_id', AUTOMATIC_QA.organizationId).is('revoked_at', null).limit(101),
  }
  const values = Object.fromEntries(await Promise.all(Object.entries(reads).map(async ([key, query]) => [key, checked(await query)])))
  for (const key of ['orders', 'devices', 'allBindings']) need(Array.isArray(values[key]) && values[key].length <= 100, 'atlas_scope_inventory_incomplete')
  const snapshot = { ...values, order: values.orders.find(row => row.id === AUTOMATIC_QA.orderId),
    device: values.devices.find(row => row.id === ATLAS_QA.deviceId),
    bindings: values.allBindings.filter(row => row.device_id === ATLAS_QA.deviceId) }
  validateOperatorSnapshot(snapshot, customer)
  validateOperatorRequest(request, customer, { operationId: request.credentialOperationId }, ATLAS_QA.pcDeviceId)
  need(operatorAuthorizationDecision({ request, authorization: snapshot.authorizations[0], bindings: snapshot.bindings,
    status: snapshot.operation.provider_status }) === 'confirmed', 'atlas_operator_authorization_not_confirmed')
  const allowed = eligibleBindings({ organization: values.organization, devices: values.devices, orders: values.orders, bindings: values.allBindings })
  need(allowed.length === 1 && allowed[0].id === ATLAS_QA.bindingId && allowed[0].id === snapshot.bindings[0].id && allowed[0].device_id === ATLAS_QA.deviceId
    && allowed[0].pc_device_id === ATLAS_QA.pcDeviceId && allowed[0].provider_enrollment_id === ATLAS_QA.enrollmentId
    && allowed[0].provider_kind === 'integration' && allowed[0].provider_integration_id === AUTOMATIC_QA.integrationId
    && allowed[0].provider_grant_revision === ATLAS_QA.grantRevision && Date.parse(allowed[0].expires_at) === Date.parse(ATLAS_QA.grantExpiresAt)
    && JSON.stringify(allowed[0].approved_runbooks) === '["health_diagnostics"]', 'atlas_exact_single_eligible_binding_required')
  need(!savedBindingId || savedBindingId === allowed[0].id, 'atlas_saved_binding_changed')
  return { bindingId: allowed[0].id, grantRevision: allowed[0].provider_grant_revision, expiresAt: allowed[0].expires_at }
}
async function savedMessage(service, state) {
  if (!state.request) return null
  const rows = checked(await service.from('ticket_messages')
    .select('id,organization_id,conversation_id,sender_id,sender_type,body,is_internal_note,client_request_id')
    .eq('sender_id', AUTOMATIC_QA.userId).eq('client_request_id', state.request.clientMessageId).limit(2))
  need(Array.isArray(rows) && rows.length <= 1, 'atlas_duplicate_customer_message')
  if (!rows.length) { need(!state.acceptedMessageId, 'atlas_original_message_missing'); return null }
  const message = rows[0]
  need(message.organization_id === AUTOMATIC_QA.organizationId && message.sender_type === 'client'
    && message.is_internal_note === false && message.body === ATLAS_QA.message && uuid.test(message.id)
    && uuid.test(message.conversation_id) && (!state.conversationId || state.conversationId === message.conversation_id)
    && (!state.acceptedMessageId || state.acceptedMessageId === message.id), 'atlas_saved_customer_message_changed')
  return message
}
export function validateAtlasSnapshot(snapshot, state) {
  need(snapshot?.conversation?.id === state.conversationId && snapshot.conversation.deviceId === ATLAS_QA.deviceId
    && snapshot.conversation.controlMode === 'ai' && Array.isArray(snapshot.messages), 'atlas_customer_conversation_changed')
  const own = snapshot.messages.filter(message => message.clientMessageId === state.request.clientMessageId)
  need(own.length === 1 && own[0].id === state.acceptedMessageId && own[0].senderType === 'client'
    && own[0].senderId === AUTOMATIC_QA.userId && own[0].body === ATLAS_QA.message, 'atlas_customer_message_receipt_changed')
  return snapshot
}
export function correlateAtlasProof({ state, conversation, message, jobs, operations, ticket, nativeReceipt }) {
  validateAtlasState(state)
  need(conversation?.id === state.conversationId && conversation.organization_id === AUTOMATIC_QA.organizationId
    && conversation.created_by === AUTOMATIC_QA.userId && conversation.selected_device_id === ATLAS_QA.deviceId
    && conversation.control_mode === 'ai' && conversation.ticket_id === ticket?.id, 'atlas_database_conversation_changed')
  need(message?.id === state.acceptedMessageId && message.conversation_id === state.conversationId
    && message.organization_id === AUTOMATIC_QA.organizationId && message.sender_id === AUTOMATIC_QA.userId
    && message.client_request_id === state.request.clientMessageId && message.body === ATLAS_QA.message
    && message.sender_type === 'client' && message.is_internal_note === false, 'atlas_database_message_changed')
  need(Array.isArray(jobs) && jobs.length === 1, 'atlas_exact_original_job_required')
  const job = jobs[0]
  need(uuid.test(job.id || '') && (!state.jobId || state.jobId === job.id) && job.organization_id === AUTOMATIC_QA.organizationId
    && job.conversation_id === state.conversationId && job.source_message_id === state.acceptedMessageId
    && job.ticket_id === ticket?.id && job.device_id === ATLAS_QA.deviceId && job.device_binding_id === state.bindingId
    && job.checkpoint?.decision?.runbookId === 'health_diagnostics' && job.result?.code === 'HEALTH_OBSERVED'
    && job.state === 'waiting_customer' && job.result.verified === false
    && job.result.evidence?.runbookId === 'health_diagnostics' && job.result.evidence?.pcDeviceId === ATLAS_QA.pcDeviceId
    && job.result.evidence?.deviceId === ATLAS_QA.deviceId && job.result.evidence?.bindingId === state.bindingId
    && job.result.evidence?.jobId === job.id, 'atlas_real_worker_health_outcome_unconfirmed')
  need(ticket.organization_id === AUTOMATIC_QA.organizationId && ticket.status === 'waiting_on_client', 'atlas_health_check_must_not_claim_resolution')
  need(Array.isArray(operations) && operations.length === 2 && new Set(operations.map(row => row.pc_request_id)).size === 2
    && new Set(operations.map(row => row.tool)).size === 2, 'atlas_exact_two_operations_required')
  const invocations = new Set()
  for (const operation of operations) {
    const step = /^health_diagnostics:(health|info):([a-f0-9-]{36})$/.exec(operation.step_key || '')
    need(step && uuid.test(step[2]) && operation.tool === 'system.' + step[1], 'atlas_operation_step_mismatch')
    invocations.add(step[2])
    need(uuid.test(operation.id || '') && uuid.test(operation.pc_request_id || '')
      && operation.organization_id === AUTOMATIC_QA.organizationId && operation.job_id === job.id
      && operation.device_binding_id === state.bindingId && operation.pc_device_id === ATLAS_QA.pcDeviceId
      && operation.runbook_id === 'health_diagnostics' && ATLAS_QA.tools.includes(operation.tool)
      && exact(operation.args, []) && operation.mutating === false && operation.state === 'completed'
      && operation.receipt?.deviceId === ATLAS_QA.pcDeviceId && operation.receipt?.requestId === operation.pc_request_id
      && operation.receipt.state === 'completed' && operation.receipt.pending === false
      && object(operation.receipt.result) && !operation.receipt.result.error, 'atlas_operation_receipt_unconfirmed')
  }
  need(invocations.size === 1, 'atlas_multiple_runbook_invocations_detected')
  need(nativeReceipt?.version === 1 && nativeReceipt.scope === 'isolated_atlas_diagnostic_delivery'
    && nativeReceipt.state === 'completed' && nativeReceipt.organizationId === AUTOMATIC_QA.organizationId
    && nativeReceipt.enrollmentId === ATLAS_QA.enrollmentId && nativeReceipt.deviceId === ATLAS_QA.pcDeviceId
    && nativeReceipt.kocreDeviceId === ATLAS_QA.deviceId && nativeReceipt.runtimeClosed === true
    && nativeReceipt.integrationId === AUTOMATIC_QA.integrationId && uuid.test(nativeReceipt.attemptId || '')
    && (!state.nativeAttemptId || state.nativeAttemptId === nativeReceipt.attemptId)
    && nativeReceipt.nativeExecutedThisRun === true && Array.isArray(nativeReceipt.operations)
    && nativeReceipt.operations.length === 2 && new Set(nativeReceipt.operations.map(row => row.requestId)).size === 2,
  'atlas_native_delivery_proof_invalid')
  const proof = operations.map(operation => {
    const native = nativeReceipt.operations.find(row => row.requestId === operation.pc_request_id)
    const resultSha256 = canonicalResultSha256(operation.receipt.result)
    need(native?.tool === operation.tool && native.acknowledged === true && native.verified === true && hash.test(native.resultSha256 || '')
      && native.resultSha256 === resultSha256 && native.argsSha256 === canonicalResultSha256({}), 'atlas_native_worker_result_mismatch')
    return { operationId: operation.id, requestId: operation.pc_request_id, tool: operation.tool, resultSha256,
      receiptSha256: canonicalResultSha256(operation.receipt), nativeDeliveryAcknowledged: true }
  }).sort((a, b) => a.tool.localeCompare(b.tool))
  return { jobId: job.id, ticketId: ticket.id, nativeAttemptId: nativeReceipt.attemptId, operations: proof,
    customerState: 'waiting_customer', ticketState: 'waiting_on_client', resultCode: 'HEALTH_OBSERVED', resolved: false }
}

export async function main(mode = process.argv[2] || 'submit') {
  let customerDir, runtimeDir, state, statePath, page, browser, server, releaseLock, service, routeFailure, loggedIn = false
  let armed = false, submittedThisRun = false, stage = 'private_preflight'
  const secrets = new Set(), publicSurfaces = [], errors = [], background = new Set()
  const remember = promise => { background.add(promise); promise.finally(() => background.delete(promise)).catch(() => {}); return promise }
  const persist = async () => { state.updatedAt = new Date().toISOString(); validateAtlasState(state); await durableJson(statePath, state) }
  function noSecrets(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    need(![...secrets].some(secret => text.includes(secret)) && !/pc[iso]?_v1_[A-Za-z0-9_-]{20,}/.test(text)
      && !/"(?:invitation|invitationHash|invitation_hash|enrollmentToken|deviceSecret|tokenSha256)"\s*:/.test(text), 'atlas_private_material_exposed')
  }
  async function privacyCheck() {
    await Promise.all([...background])
    noSecrets(await page.evaluate(() => ({ html: document.documentElement.outerHTML,
      inputs: [...document.querySelectorAll('input,textarea')].map(element => element.value),
      session: Object.fromEntries(Object.entries(sessionStorage)), local: Object.fromEntries(Object.entries(localStorage)) })))
    publicSurfaces.forEach(noSecrets)
    need(!errors.length && !routeFailure, 'atlas_browser_error_or_unexpected_mutation')
  }
  async function customerGet(route) {
    need(route.startsWith('/api/') && !route.includes('..'), 'atlas_readback_route_invalid')
    const response = await page.request.get(AUTOMATIC_QA.base + route, { timeout: 25000 })
    need(response.status() === 200, 'atlas_customer_readback_unconfirmed')
    const value = await response.json(); noSecrets(value); return value
  }
  async function authenticateCustomerView() {
    const activation = await customerGet('/api/client-activation')
    need(activation.viewerId === AUTOMATIC_QA.userId && activation.organization?.id === AUTOMATIC_QA.organizationId
      && (activation.organization.isInternalTest ?? activation.organization.is_internal_test) === true
      && activation.organization.clientStatus === 'active' && activation.organization.supportReady === false, 'atlas_signed_in_customer_scope_changed')
    const order = activation.orders?.find(row => row.id === AUTOMATIC_QA.orderId)
    need(order?.status === 'active' && order.is_internal_test === true && order.accepted_by === AUTOMATIC_QA.userId
      && order.authorized_signer_user_id === AUTOMATIC_QA.userId && order.activation_mode === 'acceptance'
      && order.setup_ready === false && !order.payment_verified_at && !order.agreement_verified_at, 'atlas_customer_activation_changed')
  }
  async function onlineComputer() {
    const inventory = await customerGet('/api/computers')
    const computer = inventory.computers?.find(row => row.id === ATLAS_QA.enrollmentId)
    need(inventory.viewerId === AUTOMATIC_QA.userId && inventory.organization?.id === AUTOMATIC_QA.organizationId
      && computer?.deviceId === ATLAS_QA.deviceId && computer.status === 'verified' && computer.verificationSource === 'hub_enrollment'
      && computer.platform === 'darwin' && computer.connection?.state === 'online' && computer.setup?.grant?.state === 'active'
      && computer.support?.state === 'available' && JSON.stringify(computer.support.runbooks) === '["health_diagnostics"]',
    'atlas_exact_approved_runtime_not_online')
  }
  async function acceptSavedMessage() {
    const message = await savedMessage(service, state)
    if (message) { state.conversationId = message.conversation_id; state.acceptedMessageId = message.id; await persist() }
    return message
  }
  try {
    need(['submit', 'inspect'].includes(mode), 'choose_atlas_submit_or_inspect')
    customerDir = process.env.KOCRE_AUTOMATIC_QA_DIR
    runtimeDir = process.env.KOCRE_PC_RUNTIME_QA_DIR
    const activationDir = process.env.KOCRE_ACTIVATION_QA_DIR
    need([customerDir, runtimeDir, activationDir].every(value => typeof value === 'string' && path.isAbsolute(value))
      && path.basename(customerDir) === 'customer' && new Set([customerDir, runtimeDir, activationDir]).size === 3,
    'atlas_separate_private_directories_required')
    for (const dir of [path.dirname(customerDir), customerDir, runtimeDir, activationDir]) await validatePrivatePath(dir, 'directory')
    releaseLock = await acquireLock(path.join(customerDir, 'atlas-qualification.lock'))
    const customer = validateAutomaticQaState(await privateJson(path.join(customerDir, 'private-state.json')))
    need(customer.enrollmentId === ATLAS_QA.enrollmentId && customer.deviceId === ATLAS_QA.deviceId && !customer.pendingRequest, 'atlas_customer_verification_identity_required')
    const fixture = await privateJson(path.join(activationDir, 'private-fixture.json')); validateActivationFixture(fixture); secrets.add(fixture.password)
    const operatorRequest = await privateJson(path.join(path.dirname(customerDir), 'operator-request.json'))
    statePath = path.join(customerDir, privateStateName)
    state = validateAtlasState(await privateJson(statePath, true) || newAtlasState()); await persist()
    service = await readOnlyService(secret => secrets.add(secret))
    stage = 'exact_approved_scope'
    const eligibility = await readEligibility(service, customer, operatorRequest, state.bindingId)
    state.bindingId = eligibility.bindingId; await persist()
    let message = await acceptSavedMessage()
    need(mode !== 'inspect' || message, 'atlas_inspect_requires_original_message')

    stage = 'ordinary_customer_login'
    const { chromium } = await import('playwright')
    server = await chromium.launchServer({ headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'] })
    browser = await chromium.connect(server.wsEndpoint())
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 }, acceptDownloads: false })
    page = await context.newPage()
    page.on('pageerror', error => { errors.push(sha(error.message)); publicSurfaces.push(error.message) })
    page.on('console', entry => publicSurfaces.push(entry.text()))
    page.on('request', request => publicSurfaces.push(request.url()))
    page.on('download', () => { routeFailure = new AtlasFailure('atlas_unexpected_download') })
    page.on('response', response => {
      if (response.request().method() === 'GET' && new URL(response.url()).pathname.startsWith('/api/')) {
        remember(response.text().then(body => publicSurfaces.push(body)).catch(() => {}))
      }
    })
    await page.route('**/*', async route => {
      const request = route.request(), location = new URL(request.url())
      if (['GET', 'HEAD'].includes(request.method())) return route.continue()
      if (request.method() === 'OPTIONS' && [AUTOMATIC_QA.base, 'https://' + AUTOMATIC_QA.project + '.supabase.co'].includes(location.origin)) return route.continue()
      try {
        if (!loggedIn && location.origin === 'https://' + AUTOMATIC_QA.project + '.supabase.co'
          && location.pathname === '/auth/v1/token' && location.searchParams.get('grant_type') === 'password') {
          const login = request.postDataJSON()
          need(login.email === fixture.email && login.password === fixture.password, 'atlas_login_identity_changed')
          return route.continue()
        }
        need(mode === 'submit' && armed && !submittedThisRun && request.method() === 'POST'
          && location.origin === AUTOMATIC_QA.base && location.pathname === '/api/support/messages' && !location.search,
        'atlas_unexpected_browser_mutation')
        const payload = validateAtlasRequest(request.postDataJSON())
        need(!state.request || canonical(payload) === canonical(state.request), 'atlas_original_message_payload_changed')
        state.request = payload; state.firstDeliveryAt ??= new Date().toISOString()
        await persist() // fsync exact UUID, text, target and null original parents BEFORE delivery.
        submittedThisRun = true
        return route.continue()
      } catch (error) {
        routeFailure = error instanceof AtlasFailure ? error : new AtlasFailure('atlas_request_durability_failed')
        return route.abort('failed')
      }
    })
    await page.goto(AUTOMATIC_QA.base + '/login?' + new URLSearchParams({ next: '/portal/computers' }))
    await page.getByLabel('Email', { exact: true }).fill(fixture.email)
    await page.getByLabel('Password', { exact: true }).fill(fixture.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL(url => url.origin === AUTOMATIC_QA.base && url.pathname === '/portal/computers', { timeout: 30000 })
    loggedIn = true
    await page.getByRole('heading', { name: 'Your computers', exact: true }).waitFor({ timeout: 30000 })
    await authenticateCustomerView()
    if (!message) {
      stage = 'one_customer_ui_message'
      await onlineComputer()
      await readEligibility(service, customer, operatorRequest, state.bindingId)
      // The normal saved draft carries an exact selected target on a new chat.
      // A saved delivery is restored only with its original null parents/UUID.
      await page.evaluate(({ rootKey, draft, delivery }) => {
        localStorage.setItem(rootKey + ':draft', JSON.stringify(draft))
        if (delivery) localStorage.setItem(rootKey + ':delivery', JSON.stringify(delivery))
      }, { rootKey: uiRoot, draft: { message: ATLAS_QA.message, deviceId: ATLAS_QA.deviceId },
        delivery: state.request ? uiDeliveryState(state.request) : null })
      await page.goto(AUTOMATIC_QA.base + '/portal/atlas')
      await page.getByRole('heading', { name: 'Atlas & support', exact: true }).waitFor({ timeout: 30000 })
      await page.getByRole('textbox', { name: 'Message Atlas and Kocre support', exact: true }).waitFor()
      armed = true
      await page.getByRole('button', { name: state.request ? 'Retry safely' : 'Send', exact: true }).click()
      const acceptanceDeadline = Date.now() + 40000
      while (!message && Date.now() < acceptanceDeadline) {
        if (routeFailure) throw routeFailure
        if (state.request) message = await acceptSavedMessage()
        if (!message) await new Promise(resolve => setTimeout(resolve, 1000))
      }
      armed = false
      need(message, 'atlas_delivery_unconfirmed_keep_original_uuid')
    }
    stage = 'real_worker_readback'
    await page.goto(AUTOMATIC_QA.base + '/portal/atlas?conversation=' + state.conversationId)
    await page.getByRole('heading', { name: 'Atlas & support', exact: true }).waitFor({ timeout: 30000 })
    const deadline = Date.now() + 180000
    let snapshot, jobs, operations, ticket, conversation, nativeReceipt, proof
    while (Date.now() < deadline) {
      if (routeFailure) throw routeFailure
      snapshot = validateAtlasSnapshot(await customerGet('/api/support/conversations/' + state.conversationId), state)
      jobs = checked(await service.from('technician_jobs')
        .select('id,organization_id,conversation_id,ticket_id,source_message_id,device_id,device_binding_id,state,phase,checkpoint,result,attempts')
        .eq('conversation_id', state.conversationId).eq('source_message_id', state.acceptedMessageId).limit(3))
      need(jobs.length <= 1, 'atlas_duplicate_original_jobs')
      if (jobs.length) {
        need(!state.jobId || state.jobId === jobs[0].id, 'atlas_saved_job_changed')
        if (!state.jobId) { state.jobId = jobs[0].id; await persist() }
        if (['failed', 'human_owned', 'cancelled', 'succeeded'].includes(jobs[0].state)
          || jobs[0].state === 'waiting_customer' && jobs[0].result?.code !== 'HEALTH_OBSERVED') {
          throw new AtlasFailure('atlas_worker_did_not_confirm_health_runbook')
        }
      }
      if (jobs[0]?.state === 'waiting_customer' && jobs[0]?.result?.code === 'HEALTH_OBSERVED') {
        need(snapshot.work?.state === 'waiting_customer' && snapshot.ticket?.status === 'waiting_on_client'
          && snapshot.messages.some(row => row.senderType === 'system' && row.body.startsWith(ATLAS_QA.summary)),
        'atlas_customer_health_update_missing')
        const rows = await Promise.all([
          service.from('support_conversations').select('id,organization_id,created_by,selected_device_id,control_mode,ticket_id').eq('id', state.conversationId).maybeSingle(),
          service.from('technician_operations').select('id,organization_id,job_id,step_key,device_binding_id,pc_device_id,pc_request_id,runbook_id,tool,args,mutating,state,receipt').eq('job_id', jobs[0].id).limit(4),
          service.from('tickets').select('id,organization_id,status').eq('id', jobs[0].ticket_id).maybeSingle(),
        ])
        ;[conversation, operations, ticket] = rows.map(checked)
        nativeReceipt = await privateJson(path.join(runtimeDir, 'atlas-diagnostic-receipt.json'), true)
        if (nativeReceipt) {
          proof = correlateAtlasProof({ state, conversation, message, jobs, operations, ticket, nativeReceipt })
          break
        }
      }
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
    need(proof, 'atlas_full_path_unconfirmed_preserve_request_and_receipts')
    state.nativeAttemptId = proof.nativeAttemptId; state.completedAt ??= new Date().toISOString(); await persist()
    await authenticateCustomerView(); await privacyCheck()
    const desktop = path.join(customerDir, 'hosted-atlas-desktop.png')
    await page.screenshot({ path: desktop, fullPage: true }); await chmod(desktop, 0o600)
    await page.setViewportSize({ width: 390, height: 844 }); await page.reload()
    await page.getByRole('heading', { name: 'Atlas & support', exact: true }).waitFor({ timeout: 30000 })
    await page.getByText(ATLAS_QA.message, { exact: true }).waitFor({ timeout: 30000 })
    need(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'atlas_mobile_overflow')
    await privacyCheck()
    const phone = path.join(customerDir, 'hosted-atlas-phone.png')
    await page.screenshot({ path: phone, fullPage: true }); await chmod(phone, 0o600)
    const report = { version: 1, task: ATLAS_QA.task, qualified: true, mode,
      userId: AUTOMATIC_QA.userId, organizationId: AUTOMATIC_QA.organizationId, enrollmentId: ATLAS_QA.enrollmentId,
      deviceId: ATLAS_QA.deviceId, pcDeviceId: ATLAS_QA.pcDeviceId, bindingId: state.bindingId,
      clientMessageId: state.request.clientMessageId, conversationId: state.conversationId, acceptedMessageId: state.acceptedMessageId,
      ...proof, ordinaryCustomerUi: true, submittedThisRun, originalMessageCount: 1, deviceOperationCount: 2,
      mutatingDeviceOperations: 0, integrationDirectProbe: false, commercialSupportReady: false,
      browserSessionExported: false, publicInstallerQualified: false, freshWindowsInstallerTested: false,
      mobileFits: true, privateMaterialInPublicSurfaces: false, completedAt: state.completedAt }
    noSecrets(report); await durableJson(path.join(customerDir, 'atlas-report.json'), report)
    console.log(JSON.stringify(report)); return report
  } catch (error) {
    const report = { version: 1, task: ATLAS_QA.task, qualified: false, mode: ['submit', 'inspect'].includes(mode) ? mode : 'invalid', stage,
      code: error instanceof AtlasFailure ? error.code : 'atlas_qualification_failed_raw_output_withheld',
      clientMessageId: state?.request?.clientMessageId || null, conversationId: state?.conversationId || null,
      jobId: state?.jobId || null, submittedThisRun, originalRequestMustBeRetained: true,
      workerOrNativeCompletionNotClaimed: true, rawBrowserProviderAndCredentialOutputWithheld: true }
    if (customerDir && releaseLock) await durableJson(path.join(customerDir, 'atlas-failure.json'), report).catch(() => {})
    console.error(JSON.stringify(report)); process.exitCode = 1; return report
  } finally {
    if (browser) await bounded(browser.close()).catch(() => {})
    if (server) await bounded(server.close()).catch(() => server.kill().catch(() => {}))
    if (releaseLock) await releaseLock().catch(() => {})
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()
