import { after } from 'next/server'
import { requireUser, getService } from '../supabase/route-auth'
import { createSupportHandlers } from './api.js'
import { drainSupportJobs } from './worker.js'

export function scheduleSupportWork({ conversationId }) {
    after(async () => {
      try { await drainSupportJobs({ service: getService(), conversationId, maxJobs: 2 }) }
      catch (error) { console.error('support_drain_failed', { code: error?.code || 'queue_unavailable' }) }
    })
}

export const supportHandlers = createSupportHandlers({ requireUser, scheduleWork: scheduleSupportWork })
