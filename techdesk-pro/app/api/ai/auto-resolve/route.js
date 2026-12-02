import { createClient } from '@supabase/supabase-js'
import { requireAdmin, isInternalCall } from '../../../../lib/supabase/route-auth'
import { createAiJson, aiErrorResponse } from '../../../../lib/ai/openai'
import { AUTO_RESOLVE_FORMAT, validateAutoResolve } from '../../../../lib/ai/schemas'

export const maxDuration = 120

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

const AUTO_RESOLVE_ALLOWLIST = [
  'portal_account',
  'billing_scope',
]

function safeToAutoResolve(ticket) {
  if (ticket.ai_can_auto_resolve !== true) return false
  if (!Number.isFinite(ticket.ai_confidence) || ticket.ai_confidence < 0.9 || ticket.ai_confidence > 1) return false
  if (ticket.ai_access_needed !== false) return false
  if (ticket.ai_project_flag !== false) return false
  if (ticket.ai_escalation_needed !== false) return false
  if (!AUTO_RESOLVE_ALLOWLIST.includes(ticket.ai_category)) return false
  return true
}

export async function POST(request) {
  try {
    if (!isInternalCall(request)) {
      const auth = await requireAdmin()
      if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })
    }

    const { ticketId } = await request.json()

    if (!ticketId) {
      return Response.json({ error: 'Missing ticketId' }, { status: 400 })
    }

    const { data: ticket, error: ticketError } = await supabase
      .from('tickets')
      .select('*, organization:organizations(name, plan), creator:profiles!tickets_created_by_fkey(full_name)')
      .eq('id', ticketId)
      .single()

    if (ticketError && ticketError.code !== 'PGRST116') throw new Error('Could not load the ticket.')
    if (!ticket) {
      return Response.json({ error: 'Ticket not found' }, { status: 404 })
    }

    if (!safeToAutoResolve(ticket)) {
      const { error: skipError } = await supabase.from('ticket_messages').insert({
        ticket_id: ticketId,
        sender_type: 'system',
        body: `🛑 AutoResolve skipped.
Reason: this ticket does not meet the safe auto-resolution rules.
Category: ${ticket.ai_category || 'unknown'}
Confidence: ${ticket.ai_confidence ?? 'n/a'}
Access needed: ${String(ticket.ai_access_needed)}
Project flag: ${String(ticket.ai_project_flag)}
Escalation needed: ${String(ticket.ai_escalation_needed)}`,
        is_internal_note: true,
      })
      if (skipError) throw new Error('Could not save the AutoResolve skip note.')

      return Response.json({
        resolved: false,
        message: 'Ticket is not eligible for safe auto-resolution.',
      })
    }

    const response = await createAiJson({
      workload: 'draft',
      maxOutputTokens: 25000,
      format: AUTO_RESOLVE_FORMAT,
      instructions: `You are AutoResolve AI at Kocre IT Services.

Kocre IT Services is a remote-first IT support business.
You may only auto-resolve very low-risk tickets such as:
- client portal questions
- support policy / scope / plan questions
- simple FAQ-like help requests
- low-risk instruction-only guidance

You may not auto-resolve anything that requires:
- account access
- system changes
- admin actions
- billing investigation
- security judgment
- vendor coordination
- ambiguity

Return ONLY valid JSON in this exact format:
{
  "can_resolve": true,
  "confidence": 0.95,
  "auto_reply": "Full client-ready message that resolves the issue.",
  "admin_note": "Brief summary of what was resolved and why this was safe to auto-resolve.",
  "difficulty": "easy",
  "estimated_time": "5 minutes"
}`,
      input: [
        {
          role: 'user',
          content: `Safe auto-resolution candidate:
- Title: ${ticket.title}
- Description: ${ticket.description || 'No description provided'}
- AI category: ${ticket.ai_category || 'unknown'}
- AI summary: ${ticket.ai_summary || 'No summary available'}
- Client: ${ticket.organization?.name || 'Unknown'}
- Plan: ${ticket.organization?.plan || 'starter'}

Write the final reply and internal summary now.`,
        },
      ],
    })
    const parsed = validateAutoResolve(response.data)

    if (!parsed.can_resolve || parsed.confidence < 0.9 || parsed.difficulty !== 'easy' || !parsed.auto_reply.trim()) {
      return Response.json({
        resolved: false,
        message: 'AutoResolve did not return a safe resolution.',
      })
    }

    // Human-supervised: post the AI reply as an INTERNAL draft for review,
    // never directly to the client, and never auto-resolve the ticket.
    const { error: draftError } = await supabase.from('ticket_messages').insert({
      ticket_id: ticketId,
      sender_type: 'system',
      body: `🤖 AI-suggested reply — DRAFT for review. Do not forward without checking.

${parsed.auto_reply}

— Confidence: ${Math.round((parsed.confidence || 0) * 100)}% · Difficulty: ${parsed.difficulty || 'easy'}
Summary: ${parsed.admin_note || 'No note provided'}`,
      is_internal_note: true,
      ai_generated: true,
    })
    if (draftError) throw new Error('Could not save the internal AI draft.')

    const { error: updateError } = await supabase
      .from('tickets')
      .update({
        ai_summary: parsed.admin_note || ticket.ai_summary || null,
      })
      .eq('id', ticketId)
    if (updateError) throw new Error('The internal AI draft was saved, but its summary could not be saved.')

    return Response.json({
      resolved: false,
      suggested: true,
      confidence: parsed.confidence,
      suggested_reply: parsed.auto_reply,
      message: 'AI generated a draft reply for review. It has not been sent to the client.',
    })
  } catch (err) {
    console.error('AutoResolve failed:', { code: err.code || 'draft_failed' })
    return aiErrorResponse(err, 'The AI draft could not be completed. Please try again.')
  }
}
