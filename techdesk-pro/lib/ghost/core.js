import { askAiJson } from './ai.js'
import { loadTicketRuntimeContext, updateTicketStatus } from './ticket-loaders'
import {
  buildSuggestReplyPrompt,
  buildFollowupDraftPrompt,
  buildKnowledgeDraftPrompt,
} from './ticket-prompts'
import {
  upsertKnowledgeDraft,
  insertKnowledgeNote,
  publishKnowledgeArticle,
} from './knowledge'
import {
  loadGhostContextBundle,
  loadGhostSearchBundle,
  loadAssessmentReviewBundle,
  loadOnboardingReviewBundle,
} from './reasoning-loaders'
import {
  buildGhostContextPrompt,
  buildGhostSearchPrompt,
  buildAssessmentReviewPrompt,
  buildOnboardingReviewPrompt,
} from './reasoning-prompts'
import { normalizeRequestCategory } from '../support-ui'
import { logGhostEvent } from './audit'

function requireGeneratedText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`AI returned an empty or invalid ${field}. Please review the source information and retry.`)
  }
  return value.trim()
}

function normalizeKnowledgeDraft(parsed) {
  // Missing model output must not be replaced with generic, publishable-looking
  // content. In particular, never invent completed steps to fill an empty draft.
  if (!Array.isArray(parsed?.steps_taken) || parsed.steps_taken.length === 0) {
    throw new Error('AI returned no usable completed steps for the knowledge draft. Review the resolution evidence before generating it again.')
  }
  return {
    title: requireGeneratedText(parsed?.title, 'knowledge title'),
    short_summary: requireGeneratedText(parsed?.short_summary, 'knowledge summary'),
    problem: requireGeneratedText(parsed?.problem, 'knowledge problem description'),
    likely_cause: parsed.likely_cause || 'Cause to be confirmed by support lead.',
    steps_taken: parsed.steps_taken.map((step) => requireGeneratedText(step, 'completed knowledge step')),
    reusable_fix_guidance: requireGeneratedText(parsed?.reusable_fix_guidance, 'reusable fix guidance'),
    future_prevention_note:
      parsed.future_prevention_note ||
      'Add onboarding checks and proactive monitoring where applicable.',
  }
}

function buildGhostSearchFallback(query, matches) {
  if (matches.length === 0) {
    return {
      answer: `I did not find strong matches for "${query}" across tickets, organizations, assessments, drafts, or published knowledge.`,
      recommended_actions: [
        'Try a more specific client, platform, or issue keyword.',
        'Search by organization name, Microsoft 365 / Google Workspace term, or part of the ticket title.',
      ],
    }
  }

  return {
    answer: `I found ${matches.length} relevant internal records for "${query}". Review the strongest matches first and use published knowledge when available.`,
    recommended_actions: [
      'Open any published knowledge match first if it directly fits the issue.',
      'Use similar tickets and drafts to reduce duplicate work.',
      'Check lifecycle or assessment context before committing to a next step.',
    ],
  }
}

export async function getTicketCoachSuggestion(ticketId) {
  try {
    const { ticket, conversation } = await loadTicketRuntimeContext(ticketId)
    const prompt = buildSuggestReplyPrompt({ ticket, conversation })
    const parsed = await askAiJson(prompt)

    const result = {
      suggested_reply: requireGeneratedText(parsed?.suggested_reply, 'suggested reply'),
      coach: {
        tone: parsed.coach?.tone || 'Professional and clear',
        next_steps: Array.isArray(parsed.coach?.next_steps) ? parsed.coach.next_steps : [],
        internal_note: parsed.coach?.internal_note || '',
        escalation_reason: parsed.coach?.escalation_reason || '',
      },
    }

    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'suggest_reply',
      routeName: 'ghost.core.getTicketCoachSuggestion',
      summary: 'Generated Ghost coach suggestion for ticket.',
      inputPayload: { ticketId },
      outputPayload: {
        hasSuggestedReply: !!result.suggested_reply,
        hasCoach: !!result.coach,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'suggest_reply',
      routeName: 'ghost.core.getTicketCoachSuggestion',
      outcomeStatus: 'error',
      summary: err.message || 'Failed to generate Ghost coach suggestion.',
      inputPayload: { ticketId },
      outputPayload: {},
    })
    throw err
  }
}

export async function getTicketFollowupDraft(ticketId, draftType) {
  try {
    const { ticket, conversation } = await loadTicketRuntimeContext(ticketId)
    const prompt = buildFollowupDraftPrompt({ ticket, conversation, draftType })
    const parsed = await askAiJson(prompt)

    const result = {
      draft: requireGeneratedText(parsed?.draft, 'follow-up draft'),
      suggested_status: parsed.suggested_status || 'waiting_on_client',
    }

    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'generate_followup_draft',
      routeName: 'ghost.core.getTicketFollowupDraft',
      summary: `Generated follow-up draft (${draftType}).`,
      inputPayload: { ticketId, draftType },
      outputPayload: {
        suggested_status: result.suggested_status,
        hasDraft: !!result.draft,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'generate_followup_draft',
      routeName: 'ghost.core.getTicketFollowupDraft',
      outcomeStatus: 'error',
      summary: err.message || 'Failed to generate follow-up draft.',
      inputPayload: { ticketId, draftType },
      outputPayload: {},
    })
    throw err
  }
}

export async function generateTicketKnowledgeDraft(ticketId) {
  try {
    const { ticket, conversation } = await loadTicketRuntimeContext(ticketId)

    if (!['resolved', 'closed'].includes(ticket.status)) {
      throw new Error('KB/SOP drafts can only be generated from resolved or closed support requests')
    }

    const prompt = buildKnowledgeDraftPrompt({ ticket, conversation })
    const parsed = await askAiJson(prompt)
    const draft = normalizeKnowledgeDraft(parsed)

    const draftId = await upsertKnowledgeDraft(ticketId, draft, 'draft')
    await insertKnowledgeNote(ticketId, draft)

    const result = {
      draft,
      draftId,
      stored_in: 'kb_sop_drafts + ticket_messages.is_internal_note=true',
    }

    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'generate_kb_draft',
      routeName: 'ghost.core.generateTicketKnowledgeDraft',
      summary: 'Generated KB/SOP draft for ticket.',
      inputPayload: { ticketId },
      outputPayload: {
        draftId,
        title: draft.title,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'generate_kb_draft',
      routeName: 'ghost.core.generateTicketKnowledgeDraft',
      outcomeStatus: 'error',
      summary: err.message || 'Failed to generate KB draft.',
      inputPayload: { ticketId },
      outputPayload: {},
    })
    throw err
  }
}

export async function runGhostTicketAction(ticketId, action) {
  try {
    const { ticket, conversation } = await loadTicketRuntimeContext(ticketId)

    if (action === 'waiting_on_client_followup') {
      const prompt = buildFollowupDraftPrompt({
        ticket,
        conversation,
        draftType: 'waiting_on_client_followup',
      })
      const parsed = await askAiJson(prompt)
      const draft = requireGeneratedText(parsed?.draft, 'follow-up draft')

      await updateTicketStatus(ticketId, 'waiting_on_client')

      const result = {
        success: true,
        action,
        draft,
        updatedStatus: 'waiting_on_client',
        message: 'Ticket moved to waiting on client and follow-up draft prepared.',
      }

      await logGhostEvent({
        entityType: 'ticket',
        entityId: ticketId,
        actionType: action,
        routeName: 'ghost.core.runGhostTicketAction',
        summary: result.message,
        inputPayload: { ticketId, action },
        outputPayload: {
          updatedStatus: result.updatedStatus,
          hasDraft: !!result.draft,
        },
      })

      return result
    }

    if (action === 'request_access_details') {
      const prompt = buildFollowupDraftPrompt({
        ticket,
        conversation,
        draftType: 'request_access_details',
      })
      const parsed = await askAiJson(prompt)
      const draft = requireGeneratedText(parsed?.draft, 'access/details draft')

      await updateTicketStatus(ticketId, 'waiting_on_client')

      const result = {
        success: true,
        action,
        draft,
        updatedStatus: 'waiting_on_client',
        message: 'Access/details request draft prepared and ticket moved to waiting on client.',
      }

      await logGhostEvent({
        entityType: 'ticket',
        entityId: ticketId,
        actionType: action,
        routeName: 'ghost.core.runGhostTicketAction',
        summary: result.message,
        inputPayload: { ticketId, action },
        outputPayload: {
          updatedStatus: result.updatedStatus,
          hasDraft: !!result.draft,
        },
      })

      return result
    }

    if (action === 'resolve_and_publish') {
      const alreadyTerminal = ['resolved', 'closed'].includes(ticket.status)
      // A ticket that was already closed stays closed — don't misreport it as resolved.
      const finalStatus = alreadyTerminal ? ticket.status : 'resolved'

      const prompt = buildKnowledgeDraftPrompt({
        ticket: { ...ticket, status: finalStatus },
        conversation,
      })
      const parsed = await askAiJson(prompt)
      const draft = normalizeKnowledgeDraft(parsed)

      const draftId = await upsertKnowledgeDraft(ticketId, draft, 'draft')
      await insertKnowledgeNote(ticketId, draft)
      const articleId = await publishKnowledgeArticle(ticketId, draftId, draft)

      // Generation and every knowledge write must succeed before an open
      // request can be marked resolved. These writes are not a transaction:
      // if this final update fails, the published knowledge remains available.
      if (!alreadyTerminal) {
        try {
          await updateTicketStatus(ticketId, 'resolved')
        } catch (error) {
          throw new Error('The knowledge article was published, but the support request status could not be updated. Review the existing article and request before retrying.', { cause: error })
        }
      }

      const result = {
        success: true,
        action,
        updatedStatus: finalStatus,
        draft,
        draftId,
        articleId,
        message: alreadyTerminal
          ? `Knowledge article published; ticket remains ${finalStatus}.`
          : 'Ticket resolved and knowledge article published.',
      }

      await logGhostEvent({
        entityType: 'ticket',
        entityId: ticketId,
        actionType: action,
        routeName: 'ghost.core.runGhostTicketAction',
        summary: result.message,
        inputPayload: { ticketId, action },
        outputPayload: {
          updatedStatus: result.updatedStatus,
          draftId,
          articleId,
        },
      })

      return result
    }

    throw new Error('Unsupported action')
  } catch (err) {
    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: action,
      routeName: 'ghost.core.runGhostTicketAction',
      outcomeStatus: 'error',
      summary: err.message || 'Ghost ticket action failed.',
      inputPayload: { ticketId, action },
      outputPayload: {},
    })
    throw err
  }
}

export async function getGhostTicketContext(ticketId) {
  try {
    const bundle = await loadGhostContextBundle(ticketId)
    const parsed = await askAiJson(buildGhostContextPrompt(bundle))

    const result = {
      ...parsed,
      similar_tickets: bundle.filteredSimilarTickets.map((item) => ({
        id: item.id,
        ticket_number: item.ticket_number,
        title: item.title,
        summary: item.ai_summary || '',
        category: normalizeRequestCategory(item.ai_category || item.category || 'other'),
        created_at: item.created_at,
      })),
      linked_assessment: bundle.linkedAssessment,
      kb_signal: bundle.kbSignal,
      published_knowledge: bundle.relatedArticles.map((item) => ({
        id: item.id,
        title: item.title,
        summary: item.summary || item.problem || '',
        published_at: item.published_at,
      })),
    }

    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'ghost_context',
      routeName: 'ghost.core.getGhostTicketContext',
      summary: 'Built Ghost ticket context.',
      inputPayload: { ticketId },
      outputPayload: {
        similarTicketCount: result.similar_tickets.length,
        hasLinkedAssessment: !!result.linked_assessment,
        publishedKnowledgeCount: result.published_knowledge.length,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'ticket',
      entityId: ticketId,
      actionType: 'ghost_context',
      routeName: 'ghost.core.getGhostTicketContext',
      outcomeStatus: 'error',
      summary: err.message || 'Failed to build Ghost ticket context.',
      inputPayload: { ticketId },
      outputPayload: {},
    })
    throw err
  }
}

export async function runGhostSearch(query) {
  try {
    const bundle = await loadGhostSearchBundle(query)
    let synthesized = buildGhostSearchFallback(bundle.cleanedQuery, bundle.matches)

    try {
      const parsed = await askAiJson(buildGhostSearchPrompt(bundle))
      if (parsed?.answer) {
        synthesized = {
          answer: parsed.answer,
          recommended_actions: Array.isArray(parsed.recommended_actions)
            ? parsed.recommended_actions
            : [],
        }
      }
    } catch (err) {
      console.error('Ghost search synthesis fallback used:', err)
    }

    const result = {
      answer: synthesized.answer,
      recommended_actions: Array.isArray(synthesized.recommended_actions)
        ? synthesized.recommended_actions
        : [],
      counts: bundle.counts,
      matches: bundle.matches.slice(0, 20),
    }

    await logGhostEvent({
      entityType: 'search',
      entityId: null,
      actionType: 'ghost_search',
      routeName: 'ghost.core.runGhostSearch',
      summary: 'Executed Ghost search.',
      inputPayload: { query: bundle.cleanedQuery },
      outputPayload: {
        totalMatches: result.matches.length,
        counts: result.counts,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'search',
      entityId: null,
      actionType: 'ghost_search',
      routeName: 'ghost.core.runGhostSearch',
      outcomeStatus: 'error',
      summary: err.message || 'Ghost search failed.',
      inputPayload: { query },
      outputPayload: {},
    })
    throw err
  }
}

export async function reviewAssessmentSubmission(assessmentId) {
  try {
    const bundle = await loadAssessmentReviewBundle(assessmentId)
    const parsed = await askAiJson(buildAssessmentReviewPrompt(bundle))

    const result = {
      qualification_summary: parsed.qualification_summary || 'No summary returned.',
      fit_score: typeof parsed.fit_score === 'number' ? parsed.fit_score : 0,
      fit_label: parsed.fit_label || 'unclear_fit',
      urgency_signal: parsed.urgency_signal || 'medium',
      recommended_status: parsed.recommended_status || 'contacted',
      recommended_next_action: parsed.recommended_next_action || 'Review manually.',
      review_flag: parsed.review_flag || 'human_review',
      onboarding_readiness: parsed.onboarding_readiness || 'needs_manual_review',
      operator_warning: parsed.operator_warning || 'Review carefully before proceeding.',
    }

    await logGhostEvent({
      entityType: 'assessment',
      entityId: assessmentId,
      actionType: 'assessment_review',
      routeName: 'ghost.core.reviewAssessmentSubmission',
      summary: 'Reviewed assessment submission.',
      inputPayload: { assessmentId },
      outputPayload: {
        fit_label: result.fit_label,
        fit_score: result.fit_score,
        recommended_status: result.recommended_status,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'assessment',
      entityId: assessmentId,
      actionType: 'assessment_review',
      routeName: 'ghost.core.reviewAssessmentSubmission',
      outcomeStatus: 'error',
      summary: err.message || 'Assessment review failed.',
      inputPayload: { assessmentId },
      outputPayload: {},
    })
    throw err
  }
}

export async function reviewOnboardingState(organizationId) {
  try {
    const bundle = await loadOnboardingReviewBundle(organizationId)
    const parsed = await askAiJson(buildOnboardingReviewPrompt(bundle))

    const result = {
      lifecycle_summary: parsed.lifecycle_summary || 'No lifecycle summary returned.',
      readiness_label: parsed.readiness_label || 'needs_work',
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      recommended_client_status:
        parsed.recommended_client_status || bundle.organization.client_status || 'lead',
      recommended_onboarding_status:
        parsed.recommended_onboarding_status ||
        bundle.organization.onboarding_status ||
        'not_started',
      recommended_next_action:
        parsed.recommended_next_action || 'Review organization manually.',
      operator_warning:
        parsed.operator_warning ||
        'Confirm prerequisites before moving this organization forward.',
    }

    await logGhostEvent({
      entityType: 'organization',
      entityId: organizationId,
      actionType: 'onboarding_review',
      routeName: 'ghost.core.reviewOnboardingState',
      summary: 'Reviewed onboarding/lifecycle state.',
      inputPayload: { organizationId },
      outputPayload: {
        readiness_label: result.readiness_label,
        recommended_client_status: result.recommended_client_status,
        recommended_onboarding_status: result.recommended_onboarding_status,
      },
    })

    return result
  } catch (err) {
    await logGhostEvent({
      entityType: 'organization',
      entityId: organizationId,
      actionType: 'onboarding_review',
      routeName: 'ghost.core.reviewOnboardingState',
      outcomeStatus: 'error',
      summary: err.message || 'Onboarding review failed.',
      inputPayload: { organizationId },
      outputPayload: {},
    })
    throw err
  }
}
