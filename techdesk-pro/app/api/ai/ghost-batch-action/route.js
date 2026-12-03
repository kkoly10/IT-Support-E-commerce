import { requireAdmin } from '../../../../lib/supabase/route-auth'
import { createGhostBatchHandler } from '../../../../lib/ghost/batch.js'

export const runtime = 'nodejs'
export const maxDuration = 120
export const POST = createGhostBatchHandler({ requireAdmin })
