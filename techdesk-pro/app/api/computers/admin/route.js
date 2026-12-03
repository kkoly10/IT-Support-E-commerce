import { requireUser } from '../../../../lib/supabase/route-auth'
import { createComputerHandlers } from '../../../../lib/computers-api.js'

export const dynamic = 'force-dynamic'
const handlers = createComputerHandlers({ requireUser, staff: true })
export const GET = handlers.GET
export const POST = handlers.POST
