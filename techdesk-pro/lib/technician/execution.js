import { randomUUID } from 'node:crypto'
import { PC_REFUSAL_CODES, PersonalCommandsError } from './personal-commands.js'
import {
  RUNBOOKS, TechnicianExecutionError, rejectExecution, canonical, sha256,
  normalizeJob, normalizeBinding, prepareRunbook, assertNativeTool, readManagedFile,
} from './runbooks.js'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const codeOf = error => /^[A-Z][A-Z0-9_]{1,79}$/.test(error?.code || '') ? error.code : 'EXECUTION_UNAVAILABLE'
// A refusal code may establish no effect only when the receipt contains no
// contradictory evidence of a completed write. Cross-job recovery additionally
// requires an explicit provider not-started outcome, matching its SQL boundary.
function confirmedNoEffect(receipt, { allowKnownRefusal = false } = {}) {
  const result = receipt?.result
  if (!object(receipt) || receipt.pending !== false || !['completed', 'not_started'].includes(receipt.state) ||
      !(result == null || object(result)) ||
      ![undefined, null, 'not_started'].includes(result?.effectOutcome) ||
      ![undefined, null, 'not_started'].includes(result?.error?.outcome) ||
      result?.success === true || result?.atomic === true || result?.overwritten === true ||
      ![undefined, null, 0].includes(result?.bytes)) return false
  if (receipt.state === 'not_started') return true
  const failed = object(result) && (result.error !== undefined && result.error !== null || result.success === false)
  const explicit = result?.effectOutcome === 'not_started' || result?.error?.outcome === 'not_started'
  const knownRefusal = allowKnownRefusal && PC_REFUSAL_CODES.has(codeOf(result?.error))
  return failed && (explicit || knownRefusal)
}

const summaries = {
  DEVICE_OFFLINE: 'The selected computer is offline. The request remains saved for follow-up.',
  DEVICE_BUSY: 'The selected computer is busy. The request remains saved for follow-up.',
  KILL_SWITCH_ACTIVE: 'Remote work is stopped on the selected computer. No further actions will start.',
  PRIVATE_HUMAN_ACTIVE: 'The selected computer is in private mode. No further actions will start.',
  MODE_READ_ONLY: 'The computer currently permits observation only. The configuration was not restored.',
  DEVICE_RECONCILIATION_REQUIRED: 'An earlier action on this computer needs its outcome checked before another change can start.',
  PC_PRIOR_OPERATION_RECONCILED: 'The earlier action’s outcome has been checked. A fresh inspection is queued before further work.',
  PC_EFFECT_UNKNOWN: 'The action has no confirmed outcome yet. Its original receipt will be checked before any further change.',
  PC_OPERATION_PENDING: 'The computer is still processing the saved action. Its outcome has not been verified yet.',
  FILE_POSTCONDITION_FAILED: 'The managed configuration did not match the required state after the check. The issue remains open for review.',
}

function failureResult(error, evidence = {}) {
  const code = codeOf(error)
  return {
    status: error instanceof TechnicianExecutionError ? error.status : 'blocked',
    code, resolved: false,
    customerSummary: summaries[code] || 'The request is saved, but the technician could not verify the conditions needed to complete this work. Support review is needed.',
    evidence: { ...evidence, ...(object(error?.evidence) ? error.evidence : {}), code },
  }
}

function checkedOperation(value, { job, binding, runbookId, stepKey, tool, args, mutating }) {
  const op = value?.operation
  if (!object(value) || typeof value.created !== 'boolean' || !object(op) ||
      !UUID.test(op.id || '') || !UUID.test(op.pc_request_id || '') || op.job_id !== job.id ||
      op.device_binding_id !== binding.id || op.pc_device_id !== binding.pcDeviceId || op.runbook_id !== runbookId ||
      op.step_key !== stepKey || op.tool !== tool || op.mutating !== mutating || canonical(op.args) !== canonical(args) ||
      !['prepared', 'dispatched', 'pending', 'unknown', 'completed', 'failed'].includes(op.state)) rejectExecution('OPERATION_IDENTITY_MISMATCH')
  return op
}

/**
 * Durable execution boundary; no database or model dependencies.
 *
 * operations.assertCurrent({jobId,workerId,fence,bindingId,runbookId})
 *   -> {job,binding}, from support_assert_execution.
 * operations.begin({...fenceFields,stepKey,bindingId,runbookId,tool,args,mutating})
 *   -> {operation,created,blockedOperation}, from support_begin_operation.
 * operations.record({operationId,...fenceFields,state,receipt,evidence})
 *   -> raw updated operation, from support_record_operation.
 *
 * Each operation is committed before dispatch. A failed fence/publication
 * retains its existing durable state; a caller must not finish the job as fixed.
 */
export async function executeRunbook(options = {}) {
  let recovery = null, outcome
  // Receipt recovery changes what is known about the device. One bounded fresh
  // pass avoids stale observations without consuming a new queue claim.
  for (let pass = 0; pass < 2; pass++) {
    outcome = await executeRunbookAttempt(options)
    if (recovery) outcome.evidence = { ...outcome.evidence, priorOperationRecovery: recovery }
    if (outcome.code !== 'PC_PRIOR_OPERATION_RECONCILED') return outcome
    recovery = { operationId: outcome.evidence.blockedOperationId, requestId: outcome.evidence.blockedRequestId }
  }
  return outcome
}

async function executeRunbookAttempt({ job: suppliedJob, binding: suppliedBinding, runbookId, pc, operations, now = Date.now } = {}) {
  const evidence = { runbookId, runbookVersion: 1 }
  try {
    if (!Object.values(RUNBOOKS).includes(runbookId) || !pc || !operations ||
        !['assertCurrent', 'begin', 'record'].every(name => typeof operations[name] === 'function') ||
        !['listDevices', 'capabilities', 'call', 'receipt'].every(name => typeof pc[name] === 'function')) rejectExecution('EXECUTION_CONFIGURATION_INVALID')
    const job = normalizeJob(suppliedJob)
    const binding = normalizeBinding(suppliedBinding, job, runbookId, now())
    const bindingFingerprint = sha256(canonical(binding))
    const fenceFields = { jobId: job.id, workerId: job.workerId, fence: job.fence }
    const authorityFields = { ...fenceFields, bindingId: binding.id, runbookId }
    Object.assign(evidence, { jobId: job.id, bindingId: binding.id, deviceId: binding.deviceId, pcDeviceId: binding.pcDeviceId, scopeEvidenceSha256: sha256(binding.scopeEvidence) })

    async function assertCurrent() {
      const current = await operations.assertCurrent(authorityFields)
      if (!object(current) || current.job?.id !== job.id || !current.binding) rejectExecution('EXECUTION_AUTHORITY_UNVERIFIED')
      const currentJob = normalizeJob({ ...current.job, deviceId: binding.deviceId })
      if (currentJob.organizationId !== job.organizationId || currentJob.workerId !== job.workerId || currentJob.fence !== job.fence) rejectExecution('EXECUTION_LEASE_CHANGED')
      const fresh = normalizeBinding(current.binding, job, runbookId, now())
      if (sha256(canonical(fresh)) !== bindingFingerprint) rejectExecution('EXECUTION_SCOPE_CHANGED')
    }

    await assertCurrent()
    const devices = await pc.listDevices()
    const device = devices.find(value => value.id === binding.pcDeviceId)
    if (!device || device.status === 'revoked') rejectExecution('EXECUTION_TARGET_UNAVAILABLE')
    if (device.status !== 'online') rejectExecution('DEVICE_OFFLINE')
    await assertCurrent()
    const catalog = await pc.capabilities(binding.pcDeviceId)
    if (catalog.device?.id !== binding.pcDeviceId || catalog.device.platform !== device.platform || catalog.device.status !== 'online' || catalog.catalogSource !== 'DEVICE_ANNOUNCEMENT') rejectExecution('PC_CATALOG_UNVERIFIED')
    const runbook = prepareRunbook(runbookId, binding, device.platform)
    const invocationId = randomUUID()

    async function record(operation, state, receipt = {}, extraEvidence = {}) {
      const updated = await operations.record({ ...fenceFields, operationId: operation.id, state, receipt, evidence: { recordedAt: new Date(now()).toISOString(), ...extraEvidence } })
      if (!object(updated) || updated.id !== operation.id || updated.state !== state) rejectExecution('OPERATION_SAVE_UNCONFIRMED')
      operation.state = state
      operation.receipt = receipt
      operation.evidence = extraEvidence
      return updated
    }

    function checkReceiptIdentity(receipt, operation) {
      if (!object(receipt) || receipt.deviceId !== binding.pcDeviceId || receipt.requestId !== operation.pc_request_id ||
          !['queued', 'dispatched', 'completed', 'unknown', 'not_started'].includes(receipt.state)) rejectExecution('PC_RESPONSE_IDENTITY_MISMATCH')
    }

    async function consumeReceipt(operation, receipt, validateResult) {
      try { checkReceiptIdentity(receipt, operation) } catch (error) {
        await record(operation, operation.mutating ? 'unknown' : 'failed', {}, { code: codeOf(error) })
        throw error
      }
      if (receipt.pending || ['queued', 'dispatched'].includes(receipt.state)) {
        await record(operation, 'pending', receipt)
        rejectExecution('PC_OPERATION_PENDING', { status: 'pending', evidence: { operationId: operation.id, requestId: operation.pc_request_id } })
      }
      if (receipt.state === 'unknown' || receipt.result?.effectOutcome === 'unknown') {
        await record(operation, 'unknown', receipt)
        rejectExecution('PC_EFFECT_UNKNOWN', { status: 'pending', evidence: { operationId: operation.id, requestId: operation.pc_request_id } })
      }
      const result = receipt.result
      if (receipt.state === 'not_started' || result?.error || result?.success === false || result?.executionVerified === false) {
        const code = codeOf(result?.error || { code: 'PC_NATIVE_RESULT_FAILED' })
        const notStarted = confirmedNoEffect(receipt, { allowKnownRefusal: true })
        await record(operation, operation.mutating && !notStarted ? 'unknown' : 'failed', receipt, { code, noEffect: notStarted })
        rejectExecution(code, { evidence: { operationId: operation.id, requestId: operation.pc_request_id, effectOutcome: notStarted ? 'not_started' : operation.mutating ? 'unknown' : 'observation_failed' } })
      }
      if (receipt.state !== 'completed' || !object(result)) rejectExecution('PC_RESPONSE_INVALID')
      if (validateResult && !validateResult(result)) {
        await record(operation, operation.mutating ? 'unknown' : 'failed', receipt, { code: 'PC_NATIVE_RESULT_UNVERIFIED' })
        rejectExecution('PC_NATIVE_RESULT_UNVERIFIED')
      }
      await record(operation, 'completed', receipt)
      return result
    }

    async function reconcileBlockedOperation(blocked) {
      const reference = { blockedOperationId: blocked?.id, blockedRequestId: blocked?.pc_request_id }
      // A new job may check the receipt of a cancelled predecessor. It never
      // inherits that predecessor's dispatch authority or submits its tool again.
      if (typeof operations.reconcile !== 'function' || !object(blocked) ||
          !UUID.test(blocked.id || '') || !UUID.test(blocked.job_id || '') || blocked.job_id === job.id ||
          !UUID.test(blocked.pc_request_id || '') || blocked.organization_id !== job.organizationId ||
          blocked.pc_device_id !== binding.pcDeviceId || blocked.mutating !== true ||
          blocked.runbook_id !== RUNBOOKS.RESTORE || blocked.tool !== 'filesystem.write' ||
          !['prepared', 'dispatched', 'pending', 'unknown'].includes(blocked.state) ||
          !object(blocked.args) || typeof blocked.args.path !== 'string' ||
          typeof blocked.args.content !== 'string' || blocked.args.overwrite !== true ||
          blocked.args.operationId !== `kocre-${blocked.job_id}-managed-file-restore-v1`) {
        rejectExecution('DEVICE_RECONCILIATION_REQUIRED', { evidence: reference })
      }
      await assertCurrent()
      let receipt = {}, reconciliation = 'never_dispatched', expectedState = 'failed'
      if (blocked.state !== 'prepared') {
        try { receipt = await pc.receipt({ deviceId: binding.pcDeviceId, requestId: blocked.pc_request_id }) }
        catch (error) {
          rejectExecution('PC_EFFECT_UNKNOWN', { status: 'pending', evidence: { ...reference, receiptCode: codeOf(error) } })
        }
        checkReceiptIdentity(receipt, blocked)
        const result = receipt.result
        if (receipt.pending || ['queued', 'dispatched', 'unknown'].includes(receipt.state) || result?.effectOutcome === 'unknown') {
          rejectExecution('PC_EFFECT_UNKNOWN', { status: 'pending', evidence: reference })
        }
        const completed = receipt.state === 'completed' && object(result) &&
          (result.error === undefined || result.error === null) && result.success !== false && result.executionVerified !== false &&
          !['unknown', 'not_started'].includes(result.effectOutcome) &&
          result.path === blocked.args.path && result.bytes === Buffer.byteLength(blocked.args.content, 'utf8') &&
          result.atomic === true && result.overwritten === true
        const noEffect = confirmedNoEffect(receipt)
        if (!completed && !noEffect) rejectExecution('PC_NATIVE_RESULT_UNVERIFIED', { evidence: reference })
        expectedState = completed ? 'completed' : 'failed'
        reconciliation = noEffect ? 'original_no_effect_receipt' : 'original_receipt'
      }
      // SQL independently checks the original immutable operation and terminal
      // source job. Only a current same-tenant/device lease may record this result.
      await assertCurrent()
      const reconciled = await operations.reconcile({
        ...authorityFields, operationId: blocked.id, receipt,
        evidence: { reconciliation, recordedAt: new Date(now()).toISOString() },
      })
      if (!object(reconciled) || reconciled.id !== blocked.id || reconciled.job_id !== blocked.job_id ||
          reconciled.organization_id !== job.organizationId || reconciled.pc_device_id !== binding.pcDeviceId ||
          reconciled.pc_request_id !== blocked.pc_request_id || !UUID.test(reconciled.reconciled_by_job_id || '') ||
          reconciled.state !== expectedState || canonical(reconciled.args) !== canonical(blocked.args)) {
        rejectExecution('OPERATION_SAVE_UNCONFIRMED')
      }
      // Earlier observations preceded receipt recovery. Start a new invocation
      // before deciding whether another change is necessary.
      rejectExecution('PC_PRIOR_OPERATION_RECONCILED', { status: 'pending', evidence: reference })
    }

    async function runOperation({ stepKey, tool, args, mutating = false, skip = false, validateResult }) {
      assertNativeTool(catalog, tool, args, mutating)
      await assertCurrent()
      const created = await operations.begin({ ...authorityFields, stepKey, tool, args, mutating })
      if (created?.blockedOperation) await reconcileBlockedOperation(created.blockedOperation)
      const operation = checkedOperation(created, { job, binding, runbookId, stepKey, tool, args, mutating })
      if (operation.state === 'failed') {
        if (operation.evidence?.code === 'RESTORE_NOT_NEEDED') return { skipped: true, operation }
        rejectExecution('OPERATION_PREVIOUSLY_FAILED', { evidence: { operationId: operation.id, requestId: operation.pc_request_id } })
      }
      if (operation.state === 'completed') {
        checkReceiptIdentity(operation.receipt, operation)
        if (operation.receipt.state !== 'completed' || operation.receipt.result?.error || validateResult && !validateResult(operation.receipt.result)) rejectExecution('OPERATION_HISTORY_UNVERIFIED')
        return { result: operation.receipt.result, operation, reconciled: true }
      }
      if (operation.state !== 'prepared') {
        // Receipt lookup is the only permitted recovery action. Even UNKNOWN
        // or an expired/missing receipt does not authorize another submission.
        await assertCurrent()
        let receipt
        try { receipt = await pc.receipt({ deviceId: binding.pcDeviceId, requestId: operation.pc_request_id }) }
        catch (error) {
          await record(operation, 'unknown', {}, { code: codeOf(error), reconciliationRequired: true })
          rejectExecution('PC_EFFECT_UNKNOWN', { status: 'pending', evidence: { operationId: operation.id, requestId: operation.pc_request_id, receiptCode: codeOf(error) } })
        }
        return { result: await consumeReceipt(operation, receipt, validateResult), operation, reconciled: true }
      }
      if (skip) {
        await record(operation, 'failed', {}, { code: 'RESTORE_NOT_NEEDED', effectOutcome: 'not_started', noEffect: true })
        return { skipped: true, operation }
      }
      // Commit dispatch intent, then recheck the live fence immediately before
      // the external call. A crash retains the same PC request UUID for lookup.
      await record(operation, 'dispatched')
      await assertCurrent()
      let receipt
      try { receipt = await pc.call({ deviceId: binding.pcDeviceId, requestId: operation.pc_request_id, tool, args }) }
      catch (error) {
        const notStarted = error instanceof PersonalCommandsError && error.effectOutcome === 'not_started'
        await record(operation, notStarted || !mutating ? 'failed' : 'unknown', {}, { code: codeOf(error), noEffect: notStarted, effectOutcome: notStarted ? 'not_started' : mutating ? 'unknown' : 'observation_failed' })
        if (mutating && !notStarted) rejectExecution('PC_EFFECT_UNKNOWN', { status: 'pending', evidence: { operationId: operation.id, requestId: operation.pc_request_id, transportCode: codeOf(error) } })
        throw error
      }
      return { result: await consumeReceipt(operation, receipt, validateResult), operation }
    }

    const observe = (label, tool, args = {}) => runOperation({ stepKey: `${runbookId}:${label}:${invocationId}`, tool, args })
    const { result: health } = await observe('health', 'system.health')
    if (health.ok !== true || health.killSwitchActive === true || health.ownerEmergencyStopActive === true || health.safetyHoldActive === true) rejectExecution(health.killSwitchActive || health.ownerEmergencyStopActive ? 'KILL_SWITCH_ACTIVE' : 'DEVICE_HEALTH_UNVERIFIED')
    evidence.health = { observedAt: new Date(now()).toISOString(), mode: health.mode, ok: true }

    if (runbookId === RUNBOOKS.HEALTH) {
      const { result: info } = await observe('info', 'system.info')
      if (info.platform !== device.platform || typeof info.hostname !== 'string' || !info.hostname || typeof info.uptimeSeconds !== 'number' || !Number.isFinite(info.uptimeSeconds) || info.uptimeSeconds < 0) rejectExecution('DEVICE_IDENTITY_UNVERIFIED')
      await assertCurrent()
      evidence.observation = { platform: info.platform, hostname: info.hostname, uptimeSeconds: info.uptimeSeconds, observedAt: new Date(now()).toISOString() }
      return { status: 'observed', code: 'HEALTH_OBSERVED', resolved: false, customerSummary: 'The selected computer responded to fresh health and system checks. These checks alone do not establish that the reported issue is resolved.', evidence }
    }

    const { result: fileInfo } = await observe('metadata', 'filesystem.info', { path: runbook.path })
    if (fileInfo.path !== runbook.path || fileInfo.type !== 'file' || !Number.isSafeInteger(fileInfo.size) || fileInfo.size < 0 || fileInfo.size > runbook.maxBytes) rejectExecution('MANAGED_FILE_TARGET_UNVERIFIED')
    const { result: beforeResult } = await observe('before', 'filesystem.read', { path: runbook.path, encoding: 'base64' })
    const before = readManagedFile(beforeResult, runbook)
    if (before.bytes !== fileInfo.size) rejectExecution('MANAGED_FILE_CHANGED_DURING_OBSERVATION')
    evidence.before = { sha256: before.sha256, bytes: before.bytes, observedAt: new Date(now()).toISOString() }
    const restoration = await runOperation({
      stepKey: `${runbookId}:restore:v1`, tool: 'filesystem.write', mutating: true, skip: before.matches,
      args: { path: runbook.path, content: runbook.expectedContent, overwrite: true, operationId: `kocre-${job.id}-managed-file-restore-v1` },
      validateResult: result => object(result) && result.path === runbook.path && result.bytes === runbook.expectedBytes && result.atomic === true && result.overwritten === true,
    })
    evidence.operation = { id: restoration.operation.id, requestId: restoration.operation.pc_request_id, changed: !restoration.skipped, reconciled: restoration.reconciled === true }
    // Always a new, separate native read after the successful/reconciled write.
    // Neither the write receipt nor its claimed hash establishes the outcome.
    const { result: afterResult, operation: verificationOperation } = await observe('verify', 'filesystem.read', { path: runbook.path, encoding: 'base64' })
    const after = readManagedFile(afterResult, runbook)
    evidence.verification = { method: 'independent_file_readback', sha256: after.sha256, bytes: after.bytes, observedAt: new Date(now()).toISOString(), matched: after.matches }
    if (!after.matches) rejectExecution('FILE_POSTCONDITION_FAILED', { status: 'failed' })
    await assertCurrent()
    await record(verificationOperation, 'completed', verificationOperation.receipt, {
      verified: true, method: 'independent_file_readback', matched: true,
      sha256: after.sha256, bytes: after.bytes, expectedSha256: runbook.expectedSha256,
      expectedBytes: runbook.expectedBytes, observedAt: evidence.verification.observedAt,
    })
    return {
      status: 'verified', code: restoration.skipped ? 'MANAGED_FILE_ALREADY_CORRECT' : 'MANAGED_FILE_RESTORED', resolved: true,
      customerSummary: restoration.skipped
        ? 'A fresh independent check confirmed that the managed configuration already matches its approved contents.'
        : 'The managed configuration was restored and its exact approved contents were verified with a separate fresh read.',
      evidence,
    }
  } catch (error) { return failureResult(error, evidence) }
}
