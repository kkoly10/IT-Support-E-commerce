import { timingSafeEqual } from 'node:crypto'
import { requireAdmin, getService } from '../../../../lib/supabase/route-auth'
import { drainSupportJobs } from '../../../../lib/support/worker.js'

export const runtime = 'nodejs'
export const maxDuration = 300

function isCron(request) {
  const expected = process.env.CRON_SECRET
  const supplied = request.headers.get('authorization') || ''
  if (!expected) return false
  const a = Buffer.from(supplied), b = Buffer.from(`Bearer ${expected}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function GET(request) {
  if (!isCron(request)) {
    const auth = await requireAdmin()
    if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })
  }
  try {
    const result = await drainSupportJobs({ service: getService(), maxJobs: 3 })
    return Response.json({ success: true, processed: result.processed, outcomes: result.outcomes }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('support_scheduled_drain_failed', { code: error?.code || 'queue_unavailable' })
    return Response.json({ error: 'The work queue could not be processed. Saved jobs remain available for recovery.' }, { status: 503 })
  }
}
