// File: app/api/ai/sentinel/route.js (new — mkdir -p app/api/ai/sentinel)

import { lookup } from 'node:dns/promises'
import net from 'node:net'
import { createClient } from '@supabase/supabase-js'
import { requireAdmin } from '../../../../lib/supabase/route-auth'
import {
  businessHoursBetween,
  getFirstAgentReplyAt,
  getResponseTargetHours,
} from '../../../../lib/sla'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

// Vercel Cron calls this every hour, and admins can trigger it from the UI.
export async function GET(request) {
  const cronSecret = process.env.CRON_SECRET
  const authHeader = request.headers.get('authorization') || ''
  const isCron = Boolean(cronSecret) && authHeader === `Bearer ${cronSecret}`

  if (!isCron) {
    const auth = await requireAdmin()
    if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })
  }

  try {
    const results = []

    // Get all organizations with monitored URLs
    const { data: orgs } = await supabase
      .from('organizations')
      .select('id, name, store_url, website_url, platform, plan')

    for (const org of (orgs || [])) {
      const checks = []

      // Check primary URL if exists
      if (org.store_url) {
        const storeCheck = await checkUrl(org.store_url, 'primary_system')
        checks.push(storeCheck)
      }

      // Check website URL if exists
      if (org.website_url) {
        const siteCheck = await checkUrl(org.website_url, 'website')
        checks.push(siteCheck)
      }

      // Check for SLA breaches
      const slaCheck = await checkSLABreaches(org.id, org.plan)
      if (slaCheck) checks.push(slaCheck)

      // Check ticket volume anomalies
      const volumeCheck = await checkTicketVolume(org.id, org.name)
      if (volumeCheck) checks.push(volumeCheck)

      // Log all findings
      for (const check of checks) {
        await supabase.from('activity_log').insert({
          organization_id: org.id,
          action: check.action,
          resource_type: 'sentinel_check',
          metadata: {
            type: check.type,
            status: check.status,
            message: check.message,
            url: check.url || null,
            severity: check.severity,
            auto_healed: check.auto_healed || false,
            checked_at: new Date().toISOString(),
          },
        })

        // If critical issue found, auto-create a ticket
        if (check.severity === 'critical' && !check.auto_healed) {
          await autoCreateTicket(org.id, check)
        }

        results.push({ org: org.name, ...check })
      }
    }

    return Response.json({
      success: true,
      timestamp: new Date().toISOString(),
      checks_run: results.length,
      results,
    })

  } catch (err) {
    console.error('Sentinel error:', err)
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// org URLs are client-controlled — never let the monitor be used to probe
// loopback/link-local/RFC1918 hosts or cloud metadata endpoints (SSRF).
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
  }
  const lower = ip.toLowerCase()
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fe80') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('::ffff:') // be conservative with v4-mapped addresses
  )
}

async function isSafeMonitorUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  try {
    const addrs = await lookup(url.hostname, { all: true, verbatim: true })
    return addrs.length > 0 && !addrs.some((a) => isPrivateIp(a.address))
  } catch {
    return false
  }
}

async function checkUrl(url, type) {
  if (!(await isSafeMonitorUrl(url))) {
    return {
      type,
      action: `${type}_check_skipped`,
      status: 'warning',
      severity: 'warning',
      message: `${type} URL is not a publicly routable http(s) address; check skipped`,
      url,
    }
  }
  try {
    const startTime = Date.now()
    const response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(10000), // 10s timeout
    })
    const responseTime = Date.now() - startTime

    if (!response.ok) {
      return {
        type,
        action: `${type}_down`,
        status: 'error',
        severity: 'critical',
        message: `${type} returned HTTP ${response.status}`,
        url,
        response_time: responseTime,
      }
    }

    if (responseTime > 5000) {
      return {
        type,
        action: `${type}_slow`,
        status: 'warning',
        severity: 'warning',
        message: `${type} is slow (${(responseTime / 1000).toFixed(1)}s response time)`,
        url,
        response_time: responseTime,
      }
    }

    return {
      type,
      action: `${type}_healthy`,
      status: 'healthy',
      severity: 'info',
      message: `${type} is up (${responseTime}ms)`,
      url,
      response_time: responseTime,
    }
  } catch (err) {
    return {
      type,
      action: `${type}_unreachable`,
      status: 'error',
      severity: 'critical',
      message: `${type} is unreachable: ${err.message}`,
      url,
    }
  }
}

async function checkSLABreaches(orgId, plan) {
  // Open tickets that may have missed their first-response target.
  const { data: tickets } = await supabase
    .from('tickets')
    .select('id, title, created_at')
    .eq('organization_id', orgId)
    .in('status', ['open', 'in_progress'])

  if (!tickets?.length) return null

  const targetHours = getResponseTargetHours(plan)
  // No target agreed yet (pending fit review, or unknown plan) — don't
  // raise breach alerts against a plan the client hasn't signed for.
  if (targetHours === null) return null

  const now = new Date().toISOString()
  const breached = []

  for (const ticket of tickets) {
    const { data: msgs } = await supabase
      .from('ticket_messages')
      .select('sender_type, is_internal_note, created_at')
      .eq('ticket_id', ticket.id)
      .order('created_at', { ascending: true })

    const firstReplyAt = getFirstAgentReplyAt(msgs, ticket.created_at)
    if (firstReplyAt) continue // already responded; not a first-response breach

    const elapsedBusinessHours = businessHoursBetween(ticket.created_at, now)
    if (elapsedBusinessHours > targetHours) breached.push(ticket)
  }

  if (breached.length === 0) return null

  return {
    type: 'sla',
    action: 'sla_breach_detected',
    status: 'warning',
    severity: 'warning',
    message: `${breached.length} ticket${breached.length > 1 ? 's' : ''} past first-response target (${targetHours} business hr${targetHours > 1 ? 's' : ''}): ${breached.map(t => `"${t.title}"`).join(', ')}`,
  }
}

async function checkTicketVolume(orgId, orgName) {
  // Get tickets in last 24 hours
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const { data: recentTickets } = await supabase
    .from('tickets')
    .select('id')
    .eq('organization_id', orgId)
    .gte('created_at', oneDayAgo)

  // Get average daily tickets over last 30 days
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
  const { data: monthTickets } = await supabase
    .from('tickets')
    .select('id')
    .eq('organization_id', orgId)
    .gte('created_at', thirtyDaysAgo)

  const todayCount = recentTickets?.length || 0
  const avgDaily = ((monthTickets?.length || 0) / 30)

  if (todayCount > 0 && avgDaily > 0 && todayCount > avgDaily * 3) {
    return {
      type: 'volume',
      action: 'ticket_spike_detected',
      status: 'warning',
      severity: 'warning',
      message: `${orgName} has ${todayCount} tickets in last 24h (3x their average of ${avgDaily.toFixed(1)}/day). Possible incident.`,
    }
  }
  return null
}

async function autoCreateTicket(orgId, check) {
  // System tickets need a creator: use the longest-standing admin so the
  // attribution is at least deterministic. With no admin at all there is no
  // valid created_by — log and skip rather than insert a row that violates
  // the FK unchecked.
  const { data: admin } = await supabase
    .from('profiles')
    .select('id')
    .eq('role', 'admin')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (!admin?.id) {
    console.error('Sentinel: no admin profile found; skipping auto-ticket for org', orgId)
    return
  }

  const { error } = await supabase.from('tickets').insert({
    organization_id: orgId,
    created_by: admin.id,
    title: `🤖 Sentinel Alert: ${check.message}`,
    description: `Sentinel AI detected an issue:\n\nType: ${check.type}\nSeverity: ${check.severity}\nDetails: ${check.message}\n\nThis ticket was auto-created by the monitoring system.`,
    category: 'helpdesk',
    priority: check.severity === 'critical' ? 'urgent' : 'high',
    status: 'open',
  })
  if (error) {
    console.error('Sentinel: auto-ticket insert failed for org', orgId, error)
  }
}
