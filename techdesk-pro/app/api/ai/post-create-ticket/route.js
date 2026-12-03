import { requireUser } from '../../../../lib/supabase/route-auth'
import { scheduleSupportWork } from '../../../../lib/support/runtime.js'
import { createLegacyPostCreateHandler } from '../../../../lib/support/legacy.js'

export const runtime = 'nodejs'
export const maxDuration = 300
export const POST = createLegacyPostCreateHandler({ requireUser, scheduleWork: scheduleSupportWork })
