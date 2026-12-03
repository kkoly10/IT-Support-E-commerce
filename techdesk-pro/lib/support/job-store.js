import { rpc } from './store.js'
import { loadWorkerContext } from './context.js'

const fence = (job) => ({ p_job_id: job.id, p_worker_id: job.lease_owner, p_fence: job.lease_fence })
export function createJobStore(service) {
  return {
    async claim(workerId, conversationId) {
      const result = await rpc(service, 'support_claim_job', { p_worker_id: workerId, p_lease_seconds: 300, p_conversation_id: conversationId || null })
      return result.job || null
    },
    context: (job) => loadWorkerContext(service, job),
    checkpoint: (job, phase, checkpoint = {}) => rpc(service, 'support_checkpoint_job', { ...fence(job), p_phase: phase, p_checkpoint: checkpoint, p_lease_seconds: 300 }),
    promote: (job, decision) => rpc(service, 'support_promote_job', { ...fence(job), p_title: decision.title, p_category: decision.category, p_priority: decision.priority }),
    finish: (job, { state, result, publicMessage = null, ticketStatus = null }) => rpc(service, 'support_finish_job', { ...fence(job), p_state: state, p_result: result, p_public_message: publicMessage, p_ticket_status: ticketStatus }),
    operations: {
      async assertCurrent({ jobId, workerId, fence: generation, bindingId, runbookId }) {
        // Extend a still-current lease before a bounded provider request.
        await rpc(service, 'support_checkpoint_job', { p_job_id: jobId, p_worker_id: workerId, p_fence: generation, p_phase: 'device_work', p_checkpoint: {}, p_lease_seconds: 300 })
        return rpc(service, 'support_assert_execution', { p_job_id: jobId, p_worker_id: workerId, p_fence: generation, p_binding_id: bindingId, p_runbook_id: runbookId })
      },
      begin: ({ jobId, workerId, fence: generation, stepKey, bindingId, runbookId, tool, args, mutating }) => rpc(service, 'support_begin_operation', {
        p_job_id: jobId, p_worker_id: workerId, p_fence: generation, p_step_key: stepKey,
        p_binding_id: bindingId, p_runbook_id: runbookId, p_tool: tool, p_args: args, p_mutating: mutating,
      }),
      reconcile: ({ operationId, jobId, workerId, fence: generation, bindingId, runbookId, receipt, evidence }) => rpc(service, 'support_reconcile_operation', {
        p_operation_id: operationId, p_job_id: jobId, p_worker_id: workerId, p_fence: generation,
        p_binding_id: bindingId, p_runbook_id: runbookId, p_receipt: receipt, p_evidence: evidence,
      }),
      record: ({ operationId, jobId, workerId, fence: generation, state, receipt, evidence }) => rpc(service, 'support_record_operation', {
        p_operation_id: operationId, p_job_id: jobId, p_worker_id: workerId, p_fence: generation,
        p_state: state, p_receipt: receipt, p_evidence: evidence,
      }),
    },
  }
}
