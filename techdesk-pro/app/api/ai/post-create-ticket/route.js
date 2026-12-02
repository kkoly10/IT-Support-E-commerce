import { createClient } from '@supabase/supabase-js'
import { requireUser, assertResourceOrg } from '../../../../lib/supabase/route-auth'

// Two sequential child routes can each spend up to 90 seconds with the model.
// Leave time for their database work and for recording the orchestration result.
export const maxDuration = 240
const INTERNAL_STAGE_TIMEOUT_MS = 100000

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

async function runStage(origin, path, headers, ticketId) {
  const signal = AbortSignal.timeout(INTERNAL_STAGE_TIMEOUT_MS)
  let readingBody = false
  try {
    const response = await fetch(`${origin}${path}`, {
      method: 'POST', headers, body: JSON.stringify({ ticketId }), signal,
      // Never forward the internal credential through an unexpected redirect.
      redirect: 'error',
    })
    if (!response.ok) {
      // Downstream errors can include private operational details. Record only
      // the status; the authenticated client receives a safe stage outcome.
      return { ok: false, status: 502, code: 'ai_stage_failed', upstreamStatus: response.status }
    }
    readingBody = true
    const data = await response.json()
    if (!isObject(data) || data.error || data.success === false) {
      return { ok: false, status: 502, code: 'ai_stage_invalid_response' }
    }
    return { ok: true, data }
  } catch (error) {
    const timedOut = signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      code: timedOut ? 'ai_stage_timeout' : readingBody ? 'ai_stage_invalid_response' : 'ai_stage_connection',
    }
  }
}

async function stageFailure(ticketId, stage, failure) {
  const timedOut = failure.code === 'ai_stage_timeout'
  let noteSaved = false
  try {
    const { error } = await supabase.from('ticket_messages').insert({
      ticket_id: ticketId,
      sender_type: 'system',
      body: `⚠️ Post-create AI workflow ${timedOut ? 'could not confirm completion' : 'stopped'} during ${stage}.\nReason: ${failure.code}${failure.upstreamStatus ? ` (HTTP ${failure.upstreamStatus})` : ''}.\nThe support request remains saved. Review the existing workflow evidence before retrying.`,
      is_internal_note: true,
    })
    noteSaved = !error
  } catch {
    // Preserve the original stage outcome if even its internal note cannot be
    // saved. A second persistence failure must not become apparent success.
  }
  console.error('Post-create AI stage failed', {
    stage, code: failure.code, upstream_status: failure.upstreamStatus || null, note_saved: noteSaved,
  })
  return Response.json({
    success: false,
    ticketSaved: true,
    stage,
    code: failure.code,
    noteSaved,
    error: timedOut
      ? 'Your support request is saved. AI follow-up did not confirm completion in time. Support can continue from your saved request.'
      : 'Your support request is saved, but AI follow-up could not finish. Support can continue from your saved request.',
  }, { status: failure.status })
}

export async function POST(request) {
  let ticketSaved = false
  try {
    const auth = await requireUser()
    if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })

    const { ticketId } = await request.json()

    if (typeof ticketId !== 'string' || !ticketId.trim()) {
      return Response.json({ error: 'Missing ticketId' }, { status: 400 })
    }

    const { data: ticket, error: ticketError } = await supabase
      .from('tickets')
      .select('id, organization_id')
      .eq('id', ticketId)
      .single()

    if (ticketError && ticketError.code !== 'PGRST116') throw new Error('Ticket lookup failed.')
    if (!ticket) {
      return Response.json({ error: 'Ticket not found' }, { status: 404 })
    }

    const denied = assertResourceOrg(ticket.organization_id, auth.profile)
    if (denied) return Response.json({ error: denied.error }, { status: denied.status })
    ticketSaved = true

    const internalKey = process.env.INTERNAL_API_KEY
    if (!internalKey) {
      // Graceful degradation when INTERNAL_API_KEY isn't configured:
      // skip downstream AI workflow instead of leaving the endpoints unauthenticated.
      const { error: noteError } = await supabase.from('ticket_messages').insert({
        ticket_id: ticketId,
        sender_type: 'system',
        body: '⚠️ Post-create AI workflow skipped (INTERNAL_API_KEY not configured).',
        is_internal_note: true,
      })
      if (noteError) {
        return Response.json({
          success: false, skipped: true, ticketSaved: true, stage: 'setup', noteSaved: false,
          error: 'Your support request is saved. AI follow-up is unavailable and its internal status could not be recorded.',
        }, { status: 500 })
      }
      return Response.json({ success: true, skipped: true, ticketSaved: true })
    }

    const origin = new URL(request.url).origin
    const internalHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${internalKey}`,
    }

    const triage = await runStage(origin, '/api/ai/triage-ticket', internalHeaders, ticketId)
    if (!triage.ok) return stageFailure(ticketId, 'triage', triage)
    if (triage.data.success !== true || !isObject(triage.data.triage)) {
      return stageFailure(ticketId, 'triage', { status: 502, code: 'ai_stage_invalid_response' })
    }

    const autoResolve = await runStage(origin, '/api/ai/auto-resolve', internalHeaders, ticketId)
    if (!autoResolve.ok) return stageFailure(ticketId, 'auto_resolve', autoResolve)
    if (typeof autoResolve.data.resolved !== 'boolean') {
      return stageFailure(ticketId, 'auto_resolve', { status: 502, code: 'ai_stage_invalid_response' })
    }

    // This endpoint is client-accessible. Internal draft text and triage
    // narratives stay in their staff-only records, even for an admin caller.
    return Response.json({
      success: true,
      ticketSaved: true,
      triage: { success: true },
      autoResolve: {
        resolved: autoResolve.data.resolved,
        suggested: autoResolve.data.suggested === true,
      },
    })
  } catch {
    console.error('Post-create AI workflow could not complete', { ticket_saved: ticketSaved })
    return Response.json(
      {
        success: false,
        ...(ticketSaved ? { ticketSaved: true } : {}),
        error: ticketSaved
          ? 'Your support request is saved, but AI follow-up could not finish. Support can continue from your saved request.'
          : 'AI follow-up could not check this request. Please review your existing support requests.',
      },
      { status: 500 }
    )
  }
}
