import { createClient } from '@supabase/supabase-js'
import { requireUser } from '../../../../lib/supabase/route-auth'
import { createAtlasChatHandler } from '../../../../lib/ai/atlas.js'

export const maxDuration = 120

const service = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

export const POST = createAtlasChatHandler({ requireUser, service })
