import { requireUser } from '../../../../lib/supabase/route-auth'
import { createSupportAdminHandlers } from '../../../../lib/support/admin.js'
export const runtime = 'nodejs'
export const maxDuration = 60
const handlers = createSupportAdminHandlers({ requireUser })
export const GET = handlers.GET
export const POST = handlers.POST
