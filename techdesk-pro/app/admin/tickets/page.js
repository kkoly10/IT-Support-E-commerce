'use client'

import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { createBrowserClient } from '@supabase/ssr'
import {
  CATEGORY_LABELS as SUPPORT_CATEGORY_LABELS,
  STATUS_COLORS,
  STATUS_LABELS as SUPPORT_STATUS_LABELS,
  toLabel,
} from '../../../lib/support-ui'
import { readSupportState, submitSupportBatch, supportStorage } from '../../../lib/support-thread-client.mjs'

const supabase = createBrowserClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
)

const STATUS_LABELS = {
  open: 'Open',
  in_progress: 'In Progress',
  waiting_on_client: 'Waiting on Client',
  resolved: 'Resolved',
  closed: 'Closed',
}

const CATEGORY_LABELS = {
  helpdesk: 'General Helpdesk',
  accounts_access: 'Accounts & Access',
  email_collaboration: 'Email & Collaboration',
  microsoft_365: 'Microsoft 365',
  google_workspace: 'Google Workspace',
  saas_admin: 'SaaS Admin',
  device_guidance: 'Device Guidance',
  security_review: 'Security Review',
  project_scoped: 'Project Scoped',
  portal_account: 'Portal Account',
  billing_scope: 'Billing & Scope',
  unknown: 'Needs Review',
  other: 'Other',
}

const statusColor = {
  open: '#e74c3c',
  in_progress: '#f39c12',
  waiting_on_client: '#9b59b6',
  resolved: '#27ae60',
  closed: '#95a5a6',
}

const priorityLabel = {
  low: '🟢',
  medium: '🟡',
  high: '🟠',
  urgent: '🔴',
}

const humanize = (value, labels) => {
  if (!value) return '—'
  if (labels?.[value]) return labels[value]
  return value.replace(/_/g, ' ')
}

function AdminTicketsContent() {
  const searchParams = useSearchParams()

  const [tickets, setTickets] = useState([])
  const [loading, setLoading] = useState(true)
  const [batchLoading, setBatchLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState(searchParams.get('status') || 'all')
  const [priorityFilter, setPriorityFilter] = useState(searchParams.get('priority') || 'all')
  const [selectedIds, setSelectedIds] = useState([])
  const [batchMessage, setBatchMessage] = useState('')
  const [batchError, setBatchError] = useState('')
  const [batchResults, setBatchResults] = useState([])
  const [batchUserId, setBatchUserId] = useState(null)
  const [pendingBatch, setPendingBatch] = useState(null)
  const [resolutionNote, setResolutionNote] = useState('')
  const batchBusy = useRef(false)
  const batchKey = `kocre:support:${batchUserId}:staff-batch`

  useEffect(() => {
    let active = true
    supabase.auth.getUser().then(({ data }) => {
      if (!active || !data.user) return
      setBatchUserId(data.user.id)
      const saved = readSupportState(supportStorage(), `kocre:support:${data.user.id}:staff-batch`)
      setPendingBatch(saved)
      if (saved?.payload.resolutionNote) setResolutionNote(saved.payload.resolutionNote)
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    loadTickets()
  }, [statusFilter, priorityFilter])

  async function loadTickets() {
    setLoading(true)

    try {
      let query = supabase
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
          ai_confidence,
          ai_can_auto_resolve,
          ai_escalation_needed,
          ai_project_flag,
          organization:organizations(name),
          assigned_agent:profiles!tickets_assigned_to_fkey(full_name)
        `)
        .order('created_at', { ascending: false })

      if (statusFilter !== 'all') query = query.eq('status', statusFilter)
      if (priorityFilter !== 'all') query = query.eq('priority', priorityFilter)

      const { data, error } = await query
      if (error) throw error

      setTickets(data || [])
      setSelectedIds([])
    } catch (err) {
      console.error('Error loading tickets:', err)
    } finally {
      setLoading(false)
    }
  }

  async function runBatchAction(action, restored = null) {
    if (!batchUserId || batchBusy.current) return
    const payload = restored?.payload || { action, ticketIds: [...selectedIds], ...(action === 'mark_resolved' ? { resolutionNote: resolutionNote.trim() } : {}) }
    if (!payload.ticketIds.length || payload.ticketIds.length > 50) { setBatchError('Choose between 1 and 50 support requests.'); return }
    if (payload.action === 'mark_resolved' && (payload.resolutionNote || '').trim().length < 12) { setBatchError('Record resolution evidence that applies to every selected request before resolving.'); return }
    batchBusy.current = true; setBatchLoading(true); setBatchMessage(''); setBatchError('')
    try {
      const data = await submitSupportBatch({
        storage: supportStorage(), key: batchKey, payload,
        signal: AbortSignal.timeout(120000),
      })
      setBatchResults(data.results)
      setBatchMessage(data.message || `${data.updatedCount} recorded; ${data.failedCount} require review.`)
      setPendingBatch(readSupportState(supportStorage(), batchKey))
      // A failed list refresh cannot undo an acknowledged per-ticket result.
      loadTickets()
    } catch (err) {
      setBatchError(err.message || 'The batch result could not be confirmed.')
      setPendingBatch(readSupportState(supportStorage(), batchKey))
    } finally {
      batchBusy.current = false; setBatchLoading(false)
    }
  }

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim()

    return tickets.filter((ticket) => {
      if (!q) return true
      return (
        ticket.title?.toLowerCase().includes(q) ||
        ticket.organization?.name?.toLowerCase().includes(q) ||
        (ticket.ai_category || '').toLowerCase().includes(q) ||
        humanize(ticket.ai_category, CATEGORY_LABELS).toLowerCase().includes(q) ||
        humanize(ticket.category, CATEGORY_LABELS).toLowerCase().includes(q) ||
        `kit-${ticket.ticket_number || ''}`.toLowerCase().includes(q)
      )
    })
  }, [tickets, search])

  const allVisibleSelected =
    filtered.length > 0 && filtered.every((ticket) => selectedIds.includes(ticket.id))

  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      setSelectedIds((prev) => prev.filter((id) => !filtered.some((ticket) => ticket.id === id)))
      return
    }

    const visibleIds = filtered.map((ticket) => ticket.id)
    setSelectedIds((prev) => [...new Set([...prev, ...visibleIds])])
  }

  const toggleTicket = (ticketId) => {
    setSelectedIds((prev) =>
      prev.includes(ticketId) ? prev.filter((id) => id !== ticketId) : [...prev, ticketId]
    )
  }

  const timeAgo = (date) => {
    const mins = Math.floor((Date.now() - new Date(date)) / 60000)
    if (mins < 60) return `${mins}m ago`
    const hrs = Math.floor(mins / 60)
    if (hrs < 24) return `${hrs}h ago`
    const days = Math.floor(hrs / 24)
    return `${days}d ago`
  }

  return (
    <div>
      <div className="admin-page-header">
        <div>
          <h1 className="admin-page-title">Support Requests</h1>
          <p className="admin-page-desc">
            {filtered.length} request{filtered.length !== 1 ? 's' : ''} · {selectedIds.length} selected
          </p>
        </div>
      </div>

      <div className="admin-filters">
        <input
          type="text"
          placeholder="Search by ticket, client, category, or AI triage..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="admin-search-input"
        />

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="admin-filter-select"
        >
          <option value="all">All Statuses</option>
          <option value="open">Open</option>
          <option value="in_progress">In Progress</option>
          <option value="waiting_on_client">Waiting on Client</option>
          <option value="resolved">Resolved</option>
          <option value="closed">Closed</option>
        </select>

        <select
          value={priorityFilter}
          onChange={(e) => setPriorityFilter(e.target.value)}
          className="admin-filter-select"
        >
          <option value="all">All Priorities</option>
          <option value="urgent">Urgent</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
        </select>
      </div>

      <div className="admin-card" style={{ marginBottom: 20 }}>
        <div className="admin-card-header">
          <h3>Batch Queue Actions</h3>
        </div>

        <label style={{ display: 'grid', gap: 6, fontSize: '.8rem', marginBottom: 12, maxWidth: 680 }}>
          Resolution evidence for every selected request
          <textarea className="admin-reply-input" rows={2} maxLength={2000} value={resolutionNote}
            disabled={batchLoading || Boolean(pendingBatch)} onChange={event => setResolutionNote(event.target.value)}
            placeholder="Describe the completed work, verification, and observed result. Resolve separately when evidence differs." />
          <span style={{ color: 'var(--ink-muted)' }}>Required only for Mark Resolved. Knowledge publishing requires an already resolved or closed request.</span>
        </label>
        {selectedIds.length > 50 && <p role="alert" style={{ color: '#b42318', fontSize: '.8rem' }}>Select at most 50 requests per batch.</p>}
        {pendingBatch && <div role="status" style={{ padding: 12, marginBottom: 12, background: '#fffaeb', borderRadius: 8, fontSize: '.82rem' }}>
          <p style={{ marginTop: 0 }}>Some outcomes are still unconfirmed. The original {pendingBatch.payload.ticketIds.length} requests and action are saved for an exact retry.</p>
          <button type="button" className="admin-btn-small" disabled={batchLoading} onClick={() => runBatchAction(pendingBatch.payload.action, pendingBatch)}>{batchLoading ? 'Checking saved batch…' : 'Retry saved batch safely'}</button>
        </div>}

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="admin-btn-small"
            disabled={batchLoading || !batchUserId || Boolean(pendingBatch) || selectedIds.length === 0 || selectedIds.length > 50}
            onClick={() => runBatchAction('mark_waiting_on_client')}
          >
            {batchLoading ? 'Working...' : 'Mark Waiting on Client'}
          </button>

          <button
            type="button"
            className="admin-btn-small"
            disabled={batchLoading || !batchUserId || Boolean(pendingBatch) || selectedIds.length === 0 || selectedIds.length > 50 || resolutionNote.trim().length < 12}
            onClick={() => runBatchAction('mark_resolved')}
          >
            {batchLoading ? 'Working...' : 'Mark Resolved'}
          </button>

          <button
            type="button"
            className="admin-btn-small"
            disabled={batchLoading || !batchUserId || Boolean(pendingBatch) || selectedIds.length === 0 || selectedIds.length > 50}
            onClick={() => runBatchAction('publish_existing_kb')}
          >
            {batchLoading ? 'Publishing...' : 'Publish Existing KB Drafts'}
          </button>
        </div>

        {batchError && <p role="alert" style={{ fontSize: '.85rem', color: '#b42318', lineHeight: 1.5 }}>{batchError}</p>}
        {batchMessage && (
          <div
            role="status"
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 8,
              background: batchResults.some(item => !item.ok) ? '#fffaeb' : '#ecfdf3',
              border: '1px solid #dbe7df',
              color: 'var(--ink)',
              fontSize: '0.86rem',
            }}
          >
            {batchMessage}
          </div>
        )}
        {batchResults.some(item => !item.ok) && <ul style={{ paddingLeft: 22, fontSize: '.82rem', lineHeight: 1.6 }}>
          {batchResults.filter(item => !item.ok).map(item => <li key={item.ticketId}>
            <a href={`/admin/tickets/${item.ticketId}`}>Review request {tickets.find(ticket => ticket.id === item.ticketId)?.ticket_number ? `KIT-${tickets.find(ticket => ticket.id === item.ticketId).ticket_number}` : item.ticketId.slice(0, 8)}</a>: {item.reason || 'Outcome unconfirmed.'}{item.retryable ? ' Retry the saved batch to check this outcome.' : ''}
          </li>)}
        </ul>}
      </div>

      <div className="admin-card" style={{ padding: 0 }}>
        {loading ? (
          <div className="admin-loading" style={{ padding: 40 }}>
            Loading support requests...
          </div>
        ) : filtered.length === 0 ? (
          <div className="admin-empty-text" style={{ padding: 40 }}>
            No support requests found
          </div>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th style={{ width: 40 }}>
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAllVisible}
                    />
                  </th>
                  <th>Request</th>
                  <th>Client</th>
                  <th>Category</th>
                  <th>AI Triage</th>
                  <th>Priority</th>
                  <th>Status</th>
                  <th>Assigned To</th>
                  <th>Created</th>
                </tr>
              </thead>

              <tbody>
                {filtered.map((ticket) => (
                  <tr key={ticket.id}>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(ticket.id)}
                        onChange={() => toggleTicket(ticket.id)}
                      />
                    </td>

                    <td
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      <div className="admin-table-title">
                        {ticket.ticket_number ? `KIT-${ticket.ticket_number}` : `#${ticket.id.slice(0, 8)}`}
                      </div>
                      <div className="admin-table-sub">{ticket.title}</div>
                    </td>

                    <td
                      className="admin-table-muted"
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      {ticket.organization?.name || '—'}
                    </td>

                    <td
                      className="admin-table-muted"
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      {humanize(ticket.category, CATEGORY_LABELS)}
                    </td>

                    <td
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem' }}>
                        {ticket.ai_category ? humanize(ticket.ai_category, CATEGORY_LABELS) : 'Not triaged'}
                      </div>

                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                        {typeof ticket.ai_confidence === 'number' && (
                          <span className="admin-status-badge" style={{ background: '#f0f2f5', color: '#4a4a4a' }}>
                            {Math.round(ticket.ai_confidence * 100)}%
                          </span>
                        )}

                        {ticket.ai_can_auto_resolve === true && (
                          <span className="admin-status-badge" style={{ background: '#27ae6018', color: '#27ae60' }}>
                            Auto-resolve eligible
                          </span>
                        )}

                        {ticket.ai_escalation_needed === true && (
                          <span className="admin-status-badge" style={{ background: '#e74c3c18', color: '#e74c3c' }}>
                            Escalation needed
                          </span>
                        )}

                        {ticket.ai_project_flag === true && (
                          <span className="admin-status-badge" style={{ background: '#f39c1218', color: '#f39c12' }}>
                            Project / Scoped
                          </span>
                        )}
                      </div>
                    </td>

                    <td
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      <span className="admin-table-sm">
                        {priorityLabel[ticket.priority] || ''} {humanize(ticket.priority)}
                      </span>
                    </td>

                    <td
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      <span
                        className="admin-status-badge"
                        style={{
                          background: `${statusColor[ticket.status] || '#8a8a8a'}18`,
                          color: statusColor[ticket.status] || '#8a8a8a',
                        }}
                      >
                        {humanize(ticket.status, STATUS_LABELS)}
                      </span>
                    </td>

                    <td
                      className="admin-table-muted"
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      {ticket.assigned_agent?.full_name || 'Unassigned'}
                    </td>

                    <td
                      className="admin-table-muted"
                      onClick={() => (window.location.href = `/admin/tickets/${ticket.id}`)}
                      style={{ cursor: 'pointer' }}
                    >
                      {timeAgo(ticket.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

export default function AdminTickets() {
  return (
    <Suspense fallback={<div className="admin-loading">Loading support requests...</div>}>
      <AdminTicketsContent />
    </Suspense>
  )
}
