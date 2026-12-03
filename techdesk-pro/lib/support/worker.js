import { randomUUID } from 'node:crypto'
import { createPersonalCommandsClient } from '../technician/personal-commands.js'
import { createPersonalCommandsEnrollmentClient } from '../technician/personal-commands-enrollment.js'
import { executeRunbook } from '../technician/execution.js'
import { eligibleBindings } from './context.js'
import { decideSupportTurn, explicitCustomerConfirmation, explicitFailureReport, validateDecision } from './decision.js'
import { createJobStore } from './job-store.js'
import { isSupportBusinessConflict } from './contracts.js'

const handoffText = 'This request is now in the Kocre human support queue. Automatic work will not start another action. Any action already in progress still needs its result checked.'
const isLostLease = (error) => error?.code === '40001' || isSupportBusinessConflict(error) || /support_(?:lease|fence|control)|stale_lease/i.test(error?.message || '')

export function createSupportComputerClient(binding) {
  return binding?.provider_kind === 'integration'
    ? createPersonalCommandsEnrollmentClient().forBinding(binding)
    : createPersonalCommandsClient()
}

function chooseBinding(context, decision, now) {
  const allowed = eligibleBindings(context, now).filter((binding) => binding.approved_runbooks.includes(decision.runbookId))
  const pinned = context.job.device_id || context.conversation.selected_device_id
  if (pinned) return allowed.find((binding) => binding.device_id === pinned && (!decision.deviceId || decision.deviceId === pinned)) || null
  // The server can infer a sole approved target. A model's choice alone cannot
  // disambiguate an unselected fleet from a vague customer report.
  return allowed.length === 1 && (!decision.deviceId || decision.deviceId === allowed[0].device_id) ? allowed[0] : null
}

function scopeBlocker(context) {
  if (['paused', 'former'].includes(context.organization.client_status)) return 'Your request is saved. Support access needs to be reviewed before device work can resume. Kocre can review the service status in Offer & Activation.'
  if (context.organization.client_status !== 'active' || context.organization.support_ready !== true) return 'Your request is saved. The current account record does not yet confirm active, ready support. Kocre will review the scope and setup before any device changes. You can follow the recorded setup steps in Offer & Activation.'
  return 'Your request is saved. Kocre needs to verify the device and the scope of authorized work before making changes.'
}

export async function processClaimedJob(initialJob, {
  store, decide = decideSupportTurn, execute = executeRunbook,
  getPc = createSupportComputerClient, now = Date.now, logger = console,
} = {}) {
  let job = initialJob
  let context
  try {
    context = await store.context(job)
    if (context.conversation.control_mode !== 'ai') return { id: job.id, outcome: 'human_owned' }
    let decision = job.checkpoint?.decision
    if (decision) decision = validateDecision(decision, context)
    else {
      job = await store.checkpoint(job, 'understanding')
      const answer = await decide(context)
      decision = validateDecision(answer.decision, context)
      job = await store.checkpoint(job, 'planning', {
        decision, ai: { model: answer.model || null, responseId: answer.responseId || null, usage: answer.usage || null },
      })
    }
    if (!context.ticket && ['support_request', 'still_broken', 'request_human'].includes(decision.intent)) {
      const promoted = await store.promote(job, decision)
      job = promoted.job
      context = await store.context(job)
    }
    const finish = async (state, result, publicMessage, ticketStatus = null) => {
      const saved = await store.finish(job, { state, result: { ...result, intent: decision.intent }, publicMessage, ticketStatus })
      return { id: job.id, outcome: saved.state, code: saved.result?.code || result.code || null }
    }
    if (decision.intent === 'request_human') return finish('human_owned', { code: 'human_requested', customerSummary: 'Human support requested.', publicSender: 'system' }, handoffText)

    if (context.ticket && decision.intent === 'confirm_working' && explicitCustomerConfirmation(context.source?.body)) {
      return finish('succeeded', { code: 'customer_confirmed', resolutionSource: 'customer', confirmedBy: context.source.sender_id, customerSummary: 'You confirmed that this issue is working.', publicSender: 'system' }, 'You reported that the issue is working. The request is marked resolved; use “Still broken” if it returns.', 'resolved')
    }
    const terminalTicket = context.ticket && ['resolved', 'closed'].includes(context.ticket.status)
    if (terminalTicket && !['still_broken', 'support_request'].includes(decision.intent) && !explicitFailureReport(context.source?.body)) {
      return finish('succeeded', { code: 'reply_recorded', customerSummary: 'Your reply is saved.' }, decision.reply || 'Your reply is saved. Use “Still broken” if this issue needs more work.')
    }

    if (decision.runbookId !== 'none') {
      const binding = chooseBinding(context, decision, now())
      if (!binding) {
        const approved = eligibleBindings(context, now())
        if (approved.length > 1 && !context.conversation.selected_device_id) return finish('waiting_customer', { code: 'device_selection_needed', customerSummary: 'Choose the affected computer to continue.', publicSender: 'system' }, 'Which computer has this issue? Select the affected device below so work is sent to the correct computer.', context.ticket ? 'waiting_on_client' : null)
        return finish('human_owned', { code: 'scope_review_required', customerSummary: 'Device access and support scope need review.', publicSender: 'system' }, scopeBlocker(context))
      }
      job = await store.checkpoint(job, 'device_work', { selectedDeviceId: binding.device_id, bindingId: binding.id, runbookId: decision.runbookId })
      let pc
      try { pc = getPc(binding) } catch {
        return finish('human_owned', { code: 'connection_not_configured', customerSummary: 'A Kocre operator needs to connect the authorized device service.', publicSender: 'system' }, 'Your request and the authorized device are recorded. The technician’s device connection still needs configuration, so this request is in the human support queue.')
      }
      const outcome = await execute({ job, binding, runbookId: decision.runbookId, pc, operations: store.operations, now })
      const result = { code: outcome.code, customerSummary: outcome.customerSummary, evidence: outcome.evidence, publicSender: 'system', verified: outcome.status === 'verified' && outcome.resolved === true }
      if (result.verified) return finish('succeeded', result, outcome.customerSummary + ' This resolves the request to restore that managed configuration. If the original application issue continues, choose “Still broken”.', 'resolved')
      if (outcome.status === 'pending' || ['DEVICE_OFFLINE', 'DEVICE_BUSY'].includes(outcome.code)) {
        if (job.attempts >= 5) {
          const customerSummary = 'Automatic recovery could not confirm the outcome. ' + handoffText
          return finish('human_owned', { ...result, customerSummary, retryLimitReached: true }, customerSummary, terminalTicket ? 'open' : null)
        }
        job = await store.checkpoint(job, 'waiting_device')
        return finish('queued', { ...result, retryAfterSeconds: 30 }, job.attempts === 1 ? outcome.customerSummary : null)
      }
      if (outcome.status === 'observed') return finish('waiting_customer', result, outcome.customerSummary + '\n\n' + (decision.reply || 'What problem are you seeing on this computer, and when did it start?'), 'waiting_on_client')
      return finish('human_owned', result, outcome.customerSummary + ' The request remains in the human support queue.', terminalTicket ? 'open' : null)
    }

    if (context.ticket && ['support_request', 'still_broken'].includes(decision.intent) && !eligibleBindings(context, now()).length && !decision.needsCustomerReply) {
      return finish('human_owned', { code: 'scope_review_required', customerSummary: 'Kocre support review is needed.', publicSender: 'system' }, scopeBlocker(context))
    }
    // Information-only help may continue even when device work is not eligible.
    // It never changes a ticket to resolved on the model's assertion.
    const state = decision.needsCustomerReply ? 'waiting_customer' : 'succeeded'
    let ticketStatus = context.ticket && decision.needsCustomerReply ? 'waiting_on_client' : terminalTicket && ['still_broken', 'support_request'].includes(decision.intent) ? 'open' : null
    if (context.ticket && ['support_request', 'still_broken'].includes(decision.intent) && !decision.needsCustomerReply) {
      return finish('human_owned', { code: 'work_requires_review', customerSummary: 'This work needs Kocre review.' }, (decision.reply ? decision.reply + '\n\n' : '') + 'This request is in the human support queue.', terminalTicket ? 'open' : null)
    }
    return finish(state, { code: 'answer_saved', customerSummary: decision.needsCustomerReply ? 'Your reply is needed to continue.' : 'Atlas has replied.' }, decision.reply || 'Your message is saved. What would you like help with?', ticketStatus)
  } catch (error) {
    if (isLostLease(error)) return { id: job.id, outcome: 'control_changed' }
    const code = /^[a-zA-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'worker_unavailable'
    logger.error?.('support_worker_failed', { job_id: job.id, code, attempt: job.attempts })
    try {
      const retry = job.attempts < 3
      const human = !retry && Boolean(context?.ticket)
      const saved = await store.finish(job, {
        state: retry ? 'queued' : human ? 'human_owned' : 'failed',
        result: { code, retryAfterSeconds: Math.min(120, 15 * (2 ** Math.max(0, job.attempts - 1))), publicSender: 'system', customerSummary: retry ? 'Your message is saved. Processing will retry shortly.' : 'Your message is saved. Automatic processing needs attention.' },
        publicMessage: retry ? null : human ? 'Your request is saved, but automatic processing could not finish. It is now in the human support queue.' : 'Your message is saved, but Atlas could not finish its response. Use “Retry assistant” to continue, or “Create support request” for hands-on help.',
      })
      return { id: job.id, outcome: saved.state === 'queued' ? 'retry_scheduled' : saved.state, code: saved.result?.code || code }
    } catch (writeError) {
      if (!isLostLease(writeError)) logger.error?.('support_worker_result_unconfirmed', { job_id: job.id, code: writeError?.code || 'database_unavailable' })
      // The durable lease is deliberately left for scheduled recovery.
      return { id: job.id, outcome: 'recovery_required', code }
    }
  }
}

export async function drainSupportJobs({ service, store = createJobStore(service), conversationId = null, maxJobs = 3, budgetMs = 220000, now = Date.now, ...dependencies } = {}) {
  const started = now(), workerId = `kocre-${randomUUID()}`, outcomes = []
  for (let index = 0; index < Math.min(10, Math.max(1, maxJobs)); index++) {
    if (index && now() - started > budgetMs - 100000) break
    const job = await store.claim(workerId, conversationId)
    if (!job) break
    outcomes.push(await processClaimedJob(job, { store, now, ...dependencies }))
  }
  return { processed: outcomes.length, outcomes }
}
