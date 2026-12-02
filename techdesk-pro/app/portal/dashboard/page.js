'use client'

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '../../../lib/supabase/client'
import {
  CATEGORY_LABELS,
  PRIORITY_COLORS,
  STATUS_COLORS,
  STATUS_LABELS,
  toLabel,
} from '../../../lib/support-ui'
import ServiceRequestSummary from '../../components/ServiceRequestSummary'
import { deriveSupportReadiness } from '../../../lib/readiness'

const CLIENT_STATUS_LABELS = {
  lead: 'Request under review',
  onboarding: 'Getting set up',
  active: 'Support active',
  paused: 'Support paused',
  former: 'Past service',
}

const AGREEMENT_STATUS_LABELS = {
  none: 'Not started',
  pending: 'Pending review',
  sent: 'Sent',
  signed: 'Signed',
}

const PAYMENT_STATUS_LABELS = {
  none: 'Not started',
  pending: 'Pending setup',
  unpaid: 'Unpaid',
  paid: 'Paid',
  failed: 'Action required',
  active: 'Active',
  past_due: 'Past Due',
}

const ONBOARDING_STATUS_LABELS = {
  not_started: 'Not started',
  in_progress: 'In progress',
  blocked: 'Blocked',
  completed: 'Completed',
}

const ACCESS_STATUS_LABELS = {
  not_started: 'Not started',
  waiting_on_client: 'Waiting on client',
  partially_received: 'Partially received',
  ready: 'Ready',
}

const DOCUMENTATION_STATUS_LABELS = {
  not_started: 'Not started',
  waiting_on_client: 'Waiting on client',
  partially_received: 'Partially received',
  complete: 'Complete',
}

const asPct = (value) => (typeof value === 'number' ? `${Math.round(value * 100)}%` : '—')

const fmtDate = (date) =>
  new Date(date).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })

function StatusPill({ value, labels }) {
  return (
    <span
      className="ticket-status"
      style={{
        background: `${STATUS_COLORS[value] || '#6b7280'}1f`,
        color: STATUS_COLORS[value] || '#6b7280',
      }}
    >
      {toLabel(value, labels)}
    </span>
  )
}

function SoftPill({ children, bg = '#f3f4f6', color = '#4b5563' }) {
  return (
    <span
      className="ticket-platform"
      style={{
        background: bg,
        color,
      }}
    >
      {children}
    </span>
  )
}

export default function DashboardPage() {
  const [profile, setProfile] = useState(null)
  const [org, setOrg] = useState(null)
  const [tickets, setTickets] = useState([])
  const [monthlyTicketCount, setMonthlyTicketCount] = useState(0)
  const [contacts, setContacts] = useState([])
  const [accessRows, setAccessRows] = useState([])
  const [documents, setDocuments] = useState([])
  const [onboardingTasks, setOnboardingTasks] = useState([])
  const [loading, setLoading] = useState(true)

  const supabase = createClient()

  useEffect(() => {
    loadDashboard()
  }, [])

  async function loadDashboard() {
    setLoading(true)

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      setLoading(false)
      return
    }

    const { data: profileData } = await supabase
      .from('profiles')
      .select('*, organizations(*)')
      .eq('id', user.id)
      .maybeSingle()

    if (!profileData) {
      setLoading(false)
      return
    }

    setProfile(profileData)
    setOrg(profileData.organizations)

    const monthStart = new Date()
    monthStart.setUTCDate(1)
    monthStart.setUTCHours(0, 0, 0, 0)

    const [ticketRes, monthlyCountRes, contactRes, accessRes, docRes, taskRes] = await Promise.all([
      supabase
        .from('tickets')
        .select(`
          id,
          ticket_number,
          title,
          status,
          priority,
          category,
          created_at,
          ai_category,
          ai_priority_recommendation,
          ai_difficulty,
          ai_estimated_time,
          ai_access_needed,
          ai_can_auto_resolve,
          ai_confidence,
          ai_project_flag,
          ai_escalation_needed
        `)
        .eq('organization_id', profileData.organization_id)
        .order('created_at', { ascending: false })
        .limit(50),

      supabase
        .from('tickets')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', profileData.organization_id)
        .gte('created_at', monthStart.toISOString()),

      supabase
        .from('organization_contacts')
        .select('*')
        .eq('organization_id', profileData.organization_id),

      supabase
        .from('organization_access_requests')
        .select('*')
        .eq('organization_id', profileData.organization_id),

      supabase
        .from('organization_documents')
        .select('*')
        .eq('organization_id', profileData.organization_id),

      supabase
        .from('onboarding_tasks')
        .select('*')
        .eq('organization_id', profileData.organization_id),
    ])

    setTickets(ticketRes.data || [])
    setMonthlyTicketCount(monthlyCountRes.count || 0)
    setContacts(contactRes.data || [])
    setAccessRows(accessRes.data || [])
    setDocuments(docRes.data || [])
    setOnboardingTasks(taskRes.data || [])
    setLoading(false)
  }

  const lifecycle = org?.client_status || 'lead'
  const requestedSelection = org?.discovery_profile?.service_selection || null

  const readiness = useMemo(
    () =>
      deriveSupportReadiness({
        organization: org || {},
        tasks: onboardingTasks,
        contacts,
        accessRows,
        documents,
      }),
    [org, onboardingTasks, contacts, accessRows, documents]
  )

  const metrics = useMemo(() => {
    const openCount = tickets.filter((t) => t.status === 'open').length
    const inProgressCount = tickets.filter((t) => t.status === 'in_progress').length
    const waitingCount = tickets.filter((t) => t.status === 'waiting_on_client').length
    const resolvedCount = tickets.filter((t) => t.status === 'resolved' || t.status === 'closed').length
    const escalatedCount = tickets.filter((t) => t.ai_escalation_needed === true).length
    const autoResolveEligible = tickets.filter((t) => t.ai_can_auto_resolve === true).length

    const planKey = String(org?.plan || '').toLowerCase()
    const isLegacyPlan = planKey === 'starter' || planKey === 'growth' || planKey === 'scale'
    // `scale` was the unlimited-tickets tier — only starter/growth carry a
    // monthly cap. Previously a scale customer with no `monthly_ticket_limit`
    // column fell back to 10 and was displayed as "X / 10".
    const hasLegacyCap = planKey === 'starter' || planKey === 'growth'
    const monthlyLimit = hasLegacyCap ? (org?.monthly_ticket_limit || 10) : null

    return {
      openCount,
      inProgressCount,
      waitingCount,
      resolvedCount,
      escalatedCount,
      autoResolveEligible,
      monthlyUsed: monthlyTicketCount,
      monthlyLimit,
      isLegacyPlan,
    }
  }, [tickets, org, monthlyTicketCount])

  const recentTickets = useMemo(() => tickets.slice(0, 6), [tickets])

  if (loading) return <div className="portal-page-loading">Loading dashboard...</div>

  return (
    <div>
      <div className="dashboard-header">
        <div>
          <h1>{lifecycle === 'lead' ? `Welcome to Kocre IT` : org?.name || 'Your Portal Dashboard'}</h1>
          {lifecycle === 'lead' ? (
            <p>{requestedSelection
              ? 'Your account is ready and your service request is with Kocre for review. Nothing has been activated or charged yet.'
              : 'Your account is ready. Choose the kind of IT help you need when you are ready to send Kocre a service request.'}</p>
          ) : lifecycle === 'onboarding' ? (
            <p>Your service is moving through setup. We’ll show only the items that need your attention before support goes live.</p>
          ) : (
            <p>
              <strong>{toLabel(lifecycle, CLIENT_STATUS_LABELS)}</strong>
              {' '}· Tickets this month:{' '}
              <strong style={{ color: metrics.monthlyLimit !== null && metrics.monthlyUsed >= metrics.monthlyLimit ? '#b45309' : undefined }}>
                {metrics.monthlyUsed}
                {metrics.monthlyLimit !== null && ` / ${metrics.monthlyLimit}`}
              </strong>
              {metrics.monthlyLimit !== null && metrics.monthlyUsed >= metrics.monthlyLimit && (
                <span style={{ color: '#b45309', fontSize: '0.85em', marginLeft: 6 }}>
                  (at your legacy plan’s allotment — overage will be reviewed in billing)
                </span>
              )}
            </p>
          )}
        </div>
        {lifecycle === 'active' ? (
          <a href="/portal/atlas" className="dashboard-new-ticket">Ask Atlas / Get support →</a>
        ) : lifecycle === 'onboarding' ? (
          <a href="/portal/onboarding" className="dashboard-new-ticket">Continue setup</a>
        ) : (
          <a href="/portal/services" className="dashboard-new-ticket">{requestedSelection ? 'Review request' : 'Choose a service'}</a>
        )}
      </div>

      <section className="dashboard-section" style={{ marginBottom: 20, borderColor: '#c8ded4', background: '#f7fbf9' }}>
        <div className="dashboard-section-header"><h2>What can we help you with?</h2></div>
        <p style={{ color: 'var(--ink-light)', fontSize: '.9rem', lineHeight: 1.7, margin: '0 0 15px' }}>
          Ask a question or describe an issue in Atlas. Your conversation stays saved, support requests keep the same history, and you can follow progress or ask for a person in one place.
          {lifecycle !== 'active' && ' You can contact us while service setup or scope is being confirmed.'}
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
          <a href="/portal/atlas" className="dashboard-new-ticket">Start or resume a conversation →</a>
          <a href="/portal/tickets/new" style={{ fontSize: '.85rem', color: 'var(--teal)' }}>Use the request form</a>
        </div>
      </section>

      {lifecycle !== 'active' && <ServiceRequestSummary selection={org?.discovery_profile?.service_selection} />}
      {(lifecycle === 'lead' || lifecycle === 'onboarding' || lifecycle === 'active') && (
        <div className="dashboard-actions" style={{ marginBottom: 18 }}>
          <a href="/portal/activation" className="action-card">
            <span className="action-icon">✅</span>
            {lifecycle === 'active' ? 'Accepted service & coverage' : 'Written offer & activation'}
          </a>
        </div>
      )}

      {lifecycle === 'lead' && requestedSelection && (
        <>
          <div className="dashboard-section" style={{ marginBottom: 16 }}>
            <div className="dashboard-section-header"><h2>What happens next</h2></div>
            <div style={{ display: 'grid', gap: 12 }}>
              {[
                ['1', 'Request received', 'Your selected service and team size are saved in your Kocre workspace.'],
                ['2', 'Kocre reviews the fit', 'We review scope, workload, devices, security needs and availability.'],
                ['3', 'We confirm the service', 'You receive the agreed scope, price and any setup requirements before you commit.'],
                ['4', 'Setup begins', 'Only then do we ask for the contacts, access, agreements or device setup your service actually needs.'],
              ].map(([step, title, copy]) => (
                <div key={step} style={{ display: 'grid', gridTemplateColumns: '34px 1fr', gap: 12, alignItems: 'start' }}>
                  <div style={{ width: 30, height: 30, borderRadius: 999, background: 'var(--teal)', color: '#fff', display: 'grid', placeItems: 'center', fontWeight: 700, fontSize: '.82rem' }}>{step}</div>
                  <div><strong>{title}</strong><div className="admin-table-muted" style={{ marginTop: 3 }}>{copy}</div></div>
                </div>
              ))}
            </div>
          </div>
          <div className="dashboard-actions" style={{ marginBottom: 20 }}>
            <a href="/portal/services" className="action-card"><span className="action-icon">🧩</span>Review service request</a>
            <a href="/portal/settings" className="action-card"><span className="action-icon">🏢</span>Company details</a>
            <a href="/portal/contacts" className="action-card"><span className="action-icon">👤</span>Primary contact</a>
          </div>
        </>
      )}

      {lifecycle === 'lead' && !requestedSelection && (
        <>
          <div className="dashboard-section" style={{ marginBottom: 16 }}>
            <div className="dashboard-section-header"><h2>Choose your support path</h2></div>
            <div className="dashboard-empty" style={{ textAlign: 'left' }}>
              <p>You created a Kocre account without choosing a service. Compare One-Time Help, Remote Desk, Managed Desk, Secure Desk, or request a custom scope when you are ready.</p>
            </div>
          </div>
          <div className="dashboard-actions" style={{ marginBottom: 20 }}>
            <a href="/portal/services" className="action-card"><span className="action-icon">🧩</span>Choose a service</a>
            <a href="/portal/settings" className="action-card"><span className="action-icon">🏢</span>Company details</a>
          </div>
        </>
      )}

      {lifecycle === 'onboarding' && (
        <>
          <div className="dashboard-section" style={{ marginBottom: 16 }}>
            <div className="dashboard-section-header"><h2>Your setup progress</h2></div>
            <div className="stat-card" style={{ width: '100%' }}>
              <div className="stat-card-value">{readiness.percent}%</div>
              <div className="stat-card-label">{readiness.ready ? 'Ready for activation' : 'Setup in progress'}</div>
              <div className="stat-card-bar"><div className="stat-card-bar-fill" style={{ width: `${readiness.percent}%` }} /></div>
              <div style={{ marginTop: 14, display: 'grid', gap: 8 }}>
                {readiness.checks.map((check) => (
                  <div key={check.key} style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                    <span className="admin-table-muted">{check.label}</span>
                    <span className="ticket-platform" style={{ background: check.passed ? '#ecfdf3' : '#f8fafc', color: check.passed ? '#067647' : '#475467' }}>
                      {check.passed ? 'Complete' : 'To do'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="dashboard-actions" style={{ marginBottom: 20 }}>
            <a href="/portal/onboarding" className="action-card"><span className="action-icon">🧭</span>Continue setup</a>
            <a href="/portal/agreements" className="action-card"><span className="action-icon">✍️</span>Agreements</a>
            <a href="/portal/contacts" className="action-card"><span className="action-icon">👥</span>Contacts</a>
            <a href="/portal/access" className="action-card"><span className="action-icon">🔐</span>Access</a>
          </div>
        </>
      )}

      {lifecycle !== 'active' ? (
        <div className="dashboard-section">
          <div className="dashboard-section-header"><h2>Support status</h2></div>
          <div className="dashboard-empty" style={{ textAlign: 'left' }}>
            <p>{lifecycle === 'lead'
              ? requestedSelection
                ? 'Support has not started yet. Kocre will confirm the service scope and next step with you before anything is activated.'
                : 'No support service has been requested yet. Choose a service when you are ready; creating the account alone does not activate or charge anything.'
              : 'Your support service is being prepared. Your onboarding page shows the items that apply to your setup.'}</p>
          </div>
        </div>
      ) : (
        <>
          <div className="dashboard-stats">
            <div className="stat-card">
              <div className="stat-card-value" style={{ color: 'var(--teal)' }}>
                {metrics.openCount}
              </div>
              <div className="stat-card-label">Open requests</div>
            </div>
            <div className="stat-card">
              <div className="stat-card-value" style={{ color: '#3b82f6' }}>
                {metrics.inProgressCount}
              </div>
              <div className="stat-card-label">In progress</div>
            </div>
            <div className="stat-card">
              <div className="stat-card-value" style={{ color: '#8b5cf6' }}>
                {metrics.waitingCount}
              </div>
              <div className="stat-card-label">Waiting on your team</div>
            </div>
            <div className="stat-card">
              <div className="stat-card-value" style={{ color: '#10b981' }}>
                {metrics.resolvedCount}
              </div>
              <div className="stat-card-label">Resolved recently</div>
            </div>
          </div>

          <div className="dashboard-section" style={{ marginTop: 16 }}>
            <div className="dashboard-section-header">
              <h2>Recent support requests</h2>
            </div>

            {recentTickets.length === 0 ? (
              <div className="dashboard-empty">
                <p>No support requests yet.</p>
              </div>
            ) : (
              <div className="ticket-list">
                {recentTickets.map((ticket) => (
                  <a key={ticket.id} href={`/portal/tickets/${ticket.id}`} className="ticket-row">
                    <div className="ticket-row-left" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                        <span className="ticket-number">
                          {ticket.ticket_number ? `KIT-${ticket.ticket_number}` : `#${ticket.id.slice(0, 8)}`}
                        </span>
                        <span className="ticket-title">{ticket.title}</span>
                      </div>
                      <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <span className="ticket-platform">
                          Category: {toLabel(ticket.category, CATEGORY_LABELS)}
                        </span>
                      </div>
                    </div>

                    <div className="ticket-row-right">
                      <span
                        className="ticket-priority"
                        style={{ color: PRIORITY_COLORS[ticket.priority] || '#6b7280' }}
                      >
                        {toLabel(ticket.priority)}
                      </span>
                      <StatusPill value={ticket.status} labels={STATUS_LABELS} />
                      <span className="ticket-date">{fmtDate(ticket.created_at)}</span>
                    </div>
                  </a>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}