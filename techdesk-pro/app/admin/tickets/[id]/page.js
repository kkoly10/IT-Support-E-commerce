'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'next/navigation'
import { createBrowserClient } from '@supabase/ssr'
import { CATEGORY_LABELS, STATUS_COLORS, STATUS_LABELS, toLabel } from '../../../../lib/support-ui'
import { readSupportState, submitSupportCommand, supportRequest, supportStorage, writeSupportState } from '../../../../lib/support-thread-client.mjs'
import TechnicianActivity from '../../../components/support/TechnicianActivity'

const supabase = createBrowserClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
)

const FOLLOW_UP_DRAFT_TYPES = [
  { key: 'waiting_on_client', label: 'Waiting on Client Draft' },
  { key: 'still_working', label: 'Still Working Update' },
  { key: 'confirm_resolution', label: 'Confirm Resolution Draft' },
  { key: 'stale_nudge', label: 'Stale Ticket Nudge' },
]

const boolLabel = (value) => {
  if (value === true) return 'Yes'
  if (value === false) return 'No'
  return '—'
}

const formatTime = (date) =>
  new Date(date).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })

const extractKBDraftFromNote = (body) => {
  if (!body || !body.includes('KB/SOP Draft JSON:')) return null

  try {
    const jsonStart = body.indexOf('{')
    if (jsonStart === -1) return null
    return JSON.parse(body.slice(jsonStart))
  } catch {
    return null
  }
}

const riskStyles = {
  low: { bg: '#ecfdf3', border: '#b7ebcc', text: '#067647' },
  medium: { bg: '#fffaeb', border: '#fedf89', text: '#b54708' },
  high: { bg: '#fef3f2', border: '#fecdca', text: '#b42318' },
}

const scopeStyles = {
  standard_support: { bg: '#ecfdf3', text: '#067647', label: 'Standard Support' },
  watch_scope: { bg: '#fffaeb', text: '#b54708', label: 'Watch Scope' },
  likely_scoped_work: { bg: '#fef3f2', text: '#b42318', label: 'Likely Scoped Work' },
}

export default function AdminTicketDetail() {
  const { id } = useParams()

  const [ticket, setTicket] = useState(null)
  const [messages, setMessages] = useState([])
  const [currentUser, setCurrentUser] = useState(null)

  const [reply, setReply] = useState('')
  const [internalNote, setInternalNote] = useState('')

  const [status, setStatus] = useState('open')
  const [priority, setPriority] = useState('medium')
  const [supportSnapshot, setSupportSnapshot] = useState(null)
  const [deliveryError, setDeliveryError] = useState('')
  const [controlError, setControlError] = useState('')
  const [resolutionNote, setResolutionNote] = useState('')
  const [replyUnconfirmed, setReplyUnconfirmed] = useState(false)
  const [noteUnconfirmed, setNoteUnconfirmed] = useState(false)
  const [pendingStaffAction, setPendingStaffAction] = useState(null)
  const mutationRef = useRef(false)
  const staffKey = kind => `kocre:support:${currentUser?.id}:ticket-${id}:staff-${kind}`


  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [savingNote, setSavingNote] = useState(false)
  const [updating, setUpdating] = useState(false)

  const [triageLoading, setTriageLoading] = useState(false)
  const [ghostLoading, setGhostLoading] = useState(false)
  const [ghostContextLoading, setGhostContextLoading] = useState(false)
  const [autoResolveLoading, setAutoResolveLoading] = useState(false)
  const [kbDraftLoading, setKbDraftLoading] = useState(false)
  const [publishLoading, setPublishLoading] = useState(false)
  const [resolveAndDraftLoading, setResolveAndDraftLoading] = useState(false)
  const [ghostActionLoading, setGhostActionLoading] = useState(false)
  const [lastGhostAction, setLastGhostAction] = useState('')
  const [ghostActionMessage, setGhostActionMessage] = useState('')
  const [followUpLoading, setFollowUpLoading] = useState(false)
  const [lastFollowUpType, setLastFollowUpType] = useState('')
  const [suggestedFollowUpStatus, setSuggestedFollowUpStatus] = useState('')

  const [showCoach, setShowCoach] = useState(false)
  const [kbDraft, setKbDraft] = useState(null)
  const [kbDraftRecord, setKbDraftRecord] = useState(null)
  const [publishedArticle, setPublishedArticle] = useState(null)
  const [ghostData, setGhostData] = useState(null)
  const [ghostContext, setGhostContext] = useState(null)

  const messagesEndRef = useRef(null)

  useEffect(() => {
    loadAll()
  }, [id])

  useEffect(() => {
    if (!id) return

    const channel = supabase
      .channel(`admin-ticket-${id}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'ticket_messages',
          filter: `ticket_id=eq.${id}`,
        },
        () => {
          loadMessages()
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  }, [id])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  useEffect(() => {
    if (!currentUser?.id) return
    const storage = supportStorage()
    const savedReply = readSupportState(storage, staffKey('reply'))
    const savedNote = readSupportState(storage, staffKey('note'))
    setReply(savedReply?.payload?.message || readSupportState(storage, staffKey('reply-draft'))?.message || '')
    setInternalNote(savedNote?.payload?.message || readSupportState(storage, staffKey('note-draft'))?.message || '')
    setReplyUnconfirmed(Boolean(savedReply)); setNoteUnconfirmed(Boolean(savedNote))
    setPendingStaffAction(readSupportState(storage, staffKey('control')))
  }, [currentUser?.id, id])

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) loadSupportSnapshot().catch(() => {})
    }, 5000)
    return () => clearInterval(timer)
  }, [id])

  async function loadSupportSnapshot() {
    const data = await supportRequest(`/api/support/tickets/${id}`)
    setSupportSnapshot(data)
    if (data.ticket?.status) setStatus(data.ticket.status)
    if (data.ticket?.priority) setPriority(data.ticket.priority)
    return data
  }

  async function staffAction(action, details = {}, restored = null) {
    if (!currentUser || mutationRef.current) return false
    mutationRef.current = true; setUpdating(true); setControlError('')
    try {
      const current = await loadSupportSnapshot()
      const result = await submitSupportCommand({
        storage: supportStorage(), key: staffKey('control'),
        path: `/api/support/conversations/${current.conversation.id}/actions`,
        payload: restored?.payload || { action, expectedRevision: current.conversation.revision, ...details },
        signal: AbortSignal.timeout(30000),
      })
      setSupportSnapshot(result); setPendingStaffAction(null)
      if (result.ticket?.status) setStatus(result.ticket.status)
      if (result.ticket?.priority) setPriority(result.ticket.priority)
      Promise.all([loadTicket(), loadMessages(), loadSupportSnapshot()]).catch(() => setControlError('The action was saved, but the latest view could not refresh. Reload to see the recorded result.'))
      return true
    } catch (err) {
      setControlError(err.message); setPendingStaffAction(readSupportState(supportStorage(), staffKey('control')))
      return false
    } finally { mutationRef.current = false; setUpdating(false) }
  }

  async function loadAll() {
    setLoading(true)
    await Promise.all([loadCurrentUser(), loadTicket(), loadMessages(), loadKnowledgeState(), loadSupportSnapshot().catch(err => setControlError(err.message))])
    await loadGhostContext()
    setLoading(false)
  }

  async function loadCurrentUser() {
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (user) setCurrentUser(user)
  }

  async function loadTicket() {
    try {
      const { data, error } = await supabase
        .from('tickets')
        .select(`
          *,
          organization:organizations(name),
          creator:profiles!tickets_created_by_fkey(full_name, email)
        `)
        .eq('id', id)
        .single()

      if (error) throw error

      setTicket(data)
      setStatus(data.status || 'open')
      setPriority(data.priority || 'medium')
    } catch (err) {
      console.error('Error loading ticket:', err)
    }
  }

  async function loadMessages() {
    try {
      const { data } = await supabase
        .from('ticket_messages')
        .select('*, sender:profiles!ticket_messages_sender_id_fkey(full_name, role)')
        .eq('ticket_id', id)
        .order('created_at', { ascending: true })

      const nextMessages = data || []
      setMessages(nextMessages)

      const latestDraftNote = [...nextMessages]
        .reverse()
        .find((msg) => msg.is_internal_note && msg.body?.includes('KB/SOP Draft JSON:'))

      if (latestDraftNote) {
        const parsed = extractKBDraftFromNote(latestDraftNote.body)
        if (parsed) setKbDraft(parsed)
      }
    } catch (err) {
      console.error('Error loading messages:', err)
    }
  }

  async function loadKnowledgeState() {
    try {
      const { data: latestDraft } = await supabase
        .from('kb_sop_drafts')
        .select('*')
        .eq('ticket_id', id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      setKbDraftRecord(latestDraft || null)

      if (latestDraft) {
        const { data: articleByDraft } = await supabase
          .from('kb_articles')
          .select('*')
          .eq('source_draft_id', latestDraft.id)
          .maybeSingle()

        setPublishedArticle(articleByDraft || null)
      } else {
        const { data: articleByTicket } = await supabase
          .from('kb_articles')
          .select('*')
          .eq('source_ticket_id', id)
          .order('published_at', { ascending: false })
          .limit(1)
          .maybeSingle()

        setPublishedArticle(articleByTicket || null)
      }
    } catch (err) {
      console.error('Knowledge state load error:', err)
      setKbDraftRecord(null)
      setPublishedArticle(null)
    }
  }

  async function loadGhostContext() {
    setGhostContextLoading(true)
    try {
      const response = await fetch('/api/ai/ghost-context', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Ghost context failed')

      setGhostContext(data.context || null)
    } catch (err) {
      console.error('Ghost context error:', err)
      setGhostContext(null)
    } finally {
      setGhostContextLoading(false)
    }
  }

  async function handleRunTriage() {
    setTriageLoading(true)
    try {
      const response = await fetch('/api/ai/triage-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'AI triage failed')

      await loadTicket()
      await loadGhostContext()
    } catch (err) {
      console.error('AI triage error:', err)
      alert(err.message || 'AI triage failed')
    } finally {
      setTriageLoading(false)
    }
  }

  async function handleGhostAdmin() {
    if (replyUnconfirmed) { setDeliveryError('Confirm delivery of the saved reply before preparing another draft.'); return }
    setGhostLoading(true)
    setGhostData(null)

    try {
      const response = await fetch('/api/ai/suggest-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Ghost Admin failed')

      if (data?.suggested_reply) {
        setGhostData(data)
        setReply(data.suggested_reply)
        setShowCoach(true)
      }
    } catch (err) {
      console.error('Ghost Admin error:', err)
      alert(err.message || 'Ghost Admin failed')
    } finally {
      setGhostLoading(false)
    }
  }

  async function handleAutoResolve() {
    setAutoResolveLoading(true)
    try {
      const response = await fetch('/api/ai/auto-resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'AutoResolve failed')

      await Promise.all([loadTicket(), loadMessages(), loadGhostContext(), loadKnowledgeState()])

      if (!data.resolved && data.message) alert(data.message)
    } catch (err) {
      console.error('AutoResolve error:', err)
      alert(err.message || 'AutoResolve failed')
    } finally {
      setAutoResolveLoading(false)
    }
  }

  async function sendStaffMessage(kind) {
    if (!currentUser || mutationRef.current) return
    const internal = kind === 'note'
    const message = internal ? internalNote : reply
    if (!message.trim()) return
    mutationRef.current = true; setDeliveryError('')
    if (internal) setSavingNote(true); else setSending(true)
    try {
      const pending = readSupportState(supportStorage(), staffKey(kind))
      const current = await loadSupportSnapshot()
      const result = await submitSupportCommand({
        storage: supportStorage(), key: staffKey(kind), path: '/api/support/messages', idField: 'clientMessageId',
        payload: pending?.payload || {
          conversationId: current.conversation.id, ticketId: id, message: message.trim(),
          internalNote: internal, requestedAction: null, deviceId: null,
        },
        validateReceipt: receipt => Boolean(receipt.acceptedMessage?.id),
        signal: AbortSignal.timeout(30000),
      })
      setSupportSnapshot(result)
      writeSupportState(supportStorage(), staffKey(`${kind}-draft`), null)
      if (internal) { setInternalNote(''); setNoteUnconfirmed(false) }
      else { setReply(''); setReplyUnconfirmed(false); setShowCoach(false); setGhostData(null); setGhostActionMessage('') }
      // These refreshes follow an acknowledged save; their failure cannot
      // change the delivery result or restore a message for duplicate sending.
      Promise.all([loadMessages(), loadTicket(), loadSupportSnapshot(), loadGhostContext()]).catch(() => {})
    } catch (err) {
      setDeliveryError(err.message)
      if (internal) setNoteUnconfirmed(Boolean(readSupportState(supportStorage(), staffKey(kind))))
      else setReplyUnconfirmed(Boolean(readSupportState(supportStorage(), staffKey(kind))))
    } finally {
      mutationRef.current = false
      if (internal) setSavingNote(false); else setSending(false)
    }
  }

  async function handleReply(e) { e.preventDefault(); await sendStaffMessage('reply') }
  async function handleSaveInternalNote(e) { e.preventDefault(); await sendStaffMessage('note') }

  async function handleStatusChange(newStatus) {
    return staffAction('set_status', {
      status: newStatus,
      ...(['resolved', 'closed'].includes(newStatus) ? { resolutionNote: resolutionNote.trim() } : {}),
    })
  }
  async function handlePriorityChange(newPriority) { await staffAction('set_priority', { priority: newPriority }) }
  async function handleAssignToMe() { await staffAction('takeover') }

  async function handleGenerateKBDraft() {
    setKbDraftLoading(true)
    try {
      const response = await fetch('/api/ai/generate-kb-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'KB/SOP draft generation failed')

      setKbDraft(data.draft || null)
      await Promise.all([loadMessages(), loadGhostContext(), loadKnowledgeState()])
    } catch (err) {
      console.error('KB draft error:', err)
      alert(err.message || 'Failed to generate KB/SOP draft')
    } finally {
      setKbDraftLoading(false)
    }
  }

  async function handleResolveAndGenerateDraft() {
    setResolveAndDraftLoading(true)
    try {
      if (status !== 'resolved' && status !== 'closed') {
        const recorded = await handleStatusChange('resolved')
        if (!recorded) return
      }

      const response = await fetch('/api/ai/generate-kb-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Failed to generate KB draft')

      setKbDraft(data.draft || null)
      await Promise.all([loadTicket(), loadMessages(), loadGhostContext(), loadKnowledgeState()])
    } catch (err) {
      console.error('Resolve + draft error:', err)
      alert(err.message || 'Failed to resolve and generate draft')
    } finally {
      setResolveAndDraftLoading(false)
    }
  }

  async function handlePublishKBDraft() {
    if (!['resolved', 'closed'].includes(status)) {
      setControlError('Record the verified resolution before publishing resolution knowledge.')
      return
    }
    if (!kbDraftRecord?.id) {
      alert('Generate a KB/SOP draft first.')
      return
    }

    setPublishLoading(true)
    try {
      const response = await fetch('/api/ai/publish-kb-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ draftId: kbDraftRecord.id }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Failed to publish KB draft')

      await loadKnowledgeState()
      alert(data.message || 'Knowledge article published.')
    } catch (err) {
      console.error('Publish KB error:', err)
      alert(err.message || 'Failed to publish KB draft')
    } finally {
      setPublishLoading(false)
    }
  }

  async function handleGhostAction(action) {
    if (replyUnconfirmed) { setDeliveryError('Confirm delivery of the saved reply before preparing another draft.'); return }
    setGhostActionLoading(true)
    setLastGhostAction(action)
    setGhostActionMessage('')

    try {
      const response = await fetch('/api/ai/ghost-ticket-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id, action }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Ghost action failed')

      if (typeof data.draft === 'string' && data.draft.trim()) {
        setReply(data.draft)
      }

      if (data.updatedStatus) {
        setStatus(data.updatedStatus)
        setTicket((prev) => ({ ...prev, status: data.updatedStatus }))
      }

      if (data.message) {
        setGhostActionMessage(data.message)
      }

      await Promise.all([loadTicket(), loadMessages(), loadGhostContext(), loadKnowledgeState()])
    } catch (err) {
      console.error('Ghost action error:', err)
      alert(err.message || 'Ghost action failed')
    } finally {
      setGhostActionLoading(false)
      setLastGhostAction('')
    }
  }

  async function handleGenerateFollowUpDraft(draftType) {
    if (replyUnconfirmed) { setDeliveryError('Confirm delivery of the saved reply before preparing another draft.'); return }
    setFollowUpLoading(true)
    setLastFollowUpType(draftType)

    try {
      const response = await fetch('/api/ai/generate-followup-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: id, draftType }),
      })

      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Failed to generate follow-up draft')

      if (typeof data.draft === 'string' && data.draft.trim()) {
        setReply(data.draft)
      }

      if (data.suggested_status && STATUS_LABELS[data.suggested_status]) {
        setSuggestedFollowUpStatus(data.suggested_status)
      } else {
        setSuggestedFollowUpStatus('')
      }
    } catch (err) {
      console.error('Follow-up draft generation error:', err)
      alert(err.message || 'Failed to generate follow-up draft')
    } finally {
      setFollowUpLoading(false)
      setLastFollowUpType('')
    }
  }

  const clientMessages = useMemo(() => messages.filter((m) => !m.is_internal_note), [messages])
  const internalNotes = useMemo(() => messages.filter((m) => m.is_internal_note), [messages])

  if (loading) return <div className="admin-loading">Loading support request...</div>
  if (!ticket) return <div className="admin-loading">Support request not found</div>

  const aiConfidence =
    typeof ticket.ai_confidence === 'number'
      ? `${Math.round(ticket.ai_confidence * 100)}%`
      : '—'
  const ghostRisk = riskStyles[ghostContext?.risk_level] || riskStyles.medium
  const ghostScope = scopeStyles[ghostContext?.scope_call] || scopeStyles.watch_scope

  return (
    <div>
      <div className="admin-breadcrumb">
        <a href="/admin/tickets">← Support Requests</a>
      </div>

      <div className="admin-ticket-layout">
        <div className="admin-ticket-main">
          <div className="admin-card">
            <div className="admin-ticket-header" style={{ marginBottom: 14 }}>
              <h1 className="admin-ticket-title">{ticket.title}</h1>

              <div className="admin-ticket-meta-row">
                <span
                  className="admin-status-badge"
                  style={{
                    background: `${STATUS_COLORS[status] || '#6b7280'}18`,
                    color: STATUS_COLORS[status] || '#6b7280',
                  }}
                >
                  {toLabel(status, STATUS_LABELS)}
                </span>
                <span className="admin-table-muted">
                  {ticket.ticket_number ? `KIT-${ticket.ticket_number}` : `#${ticket.id.slice(0, 8)}`}
                </span>
                <span className="admin-table-muted">·</span>
                <span className="admin-table-muted">{ticket.organization?.name || 'Unknown organization'}</span>
                <span className="admin-table-muted">·</span>
                <span className="admin-table-muted">Opened {formatTime(ticket.created_at)}</span>
              </div>

              {ticket.description && <p className="admin-ticket-desc">{ticket.description}</p>}
            </div>

            <div
              style={{
                display: 'flex',
                gap: 8,
                flexWrap: 'wrap',
                marginBottom: 16,
                paddingBottom: 16,
                borderBottom: '1px solid #f0ede8',
              }}
            >
              <button onClick={handleRunTriage} disabled={triageLoading} className="admin-btn-primary">
                {triageLoading ? 'Running AI Triage...' : 'Run AI Triage'}
              </button>

              <button
                onClick={handleGhostAdmin}
                disabled={ghostLoading}
                className="admin-btn-small"
                style={{ padding: '10px 18px' }}
              >
                {ghostLoading ? 'Preparing...' : 'Ghost Admin + Coach'}
              </button>

              <button
                onClick={loadGhostContext}
                disabled={ghostContextLoading}
                className="admin-btn-small"
                style={{ padding: '10px 18px' }}
              >
                {ghostContextLoading ? 'Refreshing...' : 'Refresh Ghost Context'}
              </button>

              <button onClick={handleAutoResolve} disabled={autoResolveLoading} className="admin-btn-success">
                {autoResolveLoading ? 'Attempting...' : 'Attempt AutoResolve'}
              </button>

              <button
                onClick={handleGenerateKBDraft}
                disabled={kbDraftLoading || (status !== 'resolved' && status !== 'closed')}
                className="admin-btn-small"
              >
                {kbDraftLoading ? 'Drafting KB/SOP...' : 'Generate KB/SOP Draft'}
              </button>

              <button
                onClick={handleResolveAndGenerateDraft}
                disabled={resolveAndDraftLoading}
                className="admin-btn-small"
              >
                {resolveAndDraftLoading ? 'Resolving + Drafting...' : 'Resolve + Generate Draft'}
              </button>

              <button
                onClick={handlePublishKBDraft}
                disabled={publishLoading || !kbDraftRecord}
                className="admin-btn-small"
              >
                {publishLoading ? 'Publishing...' : publishedArticle ? 'Update Published Article' : 'Publish to Knowledge Base'}
              </button>

              {publishedArticle && (
                <a href={`/admin/kb/published/${publishedArticle.id}`} className="admin-btn-small">
                  Open Published Article
                </a>
              )}
            </div>

            <div
              style={{
                marginBottom: 16,
                padding: '14px 16px',
                borderRadius: 12,
                background: '#f8fafc',
                border: '1px solid #e7edf4',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>Ghost Action Automation</h3>
                <span className="admin-table-muted">One-click operator moves</span>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="admin-btn-small"
                  onClick={() => handleGhostAction('waiting_on_client_followup')}
                  disabled={ghostActionLoading}
                >
                  {ghostActionLoading && lastGhostAction === 'waiting_on_client_followup'
                    ? 'Preparing...'
                    : 'Draft Client Follow-Up'}
                </button>

                <button
                  type="button"
                  className="admin-btn-small"
                  onClick={() => handleGhostAction('request_access_details')}
                  disabled={ghostActionLoading}
                >
                  {ghostActionLoading && lastGhostAction === 'request_access_details'
                    ? 'Preparing...'
                    : 'Draft Access / Missing Details Request'}
                </button>

                <button
                  type="button"
                  className="admin-btn-small"
                  onClick={() => handleGhostAction('resolve_and_publish')}
                  disabled={ghostActionLoading || !['resolved', 'closed'].includes(status)}
                  title={['resolved', 'closed'].includes(status) ? 'Publish documented resolution knowledge' : 'Record a resolution with evidence before publishing knowledge'}
                >
                  {ghostActionLoading && lastGhostAction === 'resolve_and_publish'
                    ? 'Publishing...'
                    : 'Publish resolution knowledge'}
                </button>
              </div>

              {ghostActionMessage && (
                <div
                  style={{
                    marginTop: 12,
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: '#ecfdf3',
                    border: '1px solid #b7ebcc',
                    color: '#067647',
                    fontSize: '0.86rem',
                  }}
                >
                  {ghostActionMessage}
                </div>
              )}
            </div>

            <div
              style={{
                marginBottom: 16,
                padding: '14px 16px',
                borderRadius: 12,
                background: '#f8fafc',
                border: '1px solid #e7edf4',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>Ghost Admin Context</h3>
                <span className="admin-table-muted">Operator view</span>
              </div>

              {ghostContextLoading ? (
                <div className="admin-table-muted">Building Ghost context...</div>
              ) : ghostContext ? (
                <div style={{ display: 'grid', gap: 12 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 12 }}>
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'white',
                        border: '1px solid #e7edf4',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 6 }}>
                        Current picture
                      </div>
                      <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                        {ghostContext.summary}
                      </div>
                    </div>

                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: ghostRisk.bg,
                        border: `1px solid ${ghostRisk.border}`,
                        color: ghostRisk.text,
                      }}
                    >
                      <div style={{ fontSize: '0.78rem', fontWeight: 700, textTransform: 'uppercase', marginBottom: 6 }}>
                        Risk level
                      </div>
                      <div style={{ fontWeight: 700, marginBottom: 6 }}>
                        {toLabel(ghostContext.risk_level)}
                      </div>
                      <div style={{ fontSize: '0.84rem', lineHeight: 1.6 }}>
                        {ghostContext.operator_warning}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'white',
                        border: '1px solid #e7edf4',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 6 }}>
                        Most likely blocker
                      </div>
                      <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                        {ghostContext.likely_blocker}
                      </div>
                    </div>

                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'white',
                        border: '1px solid #e7edf4',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 6 }}>
                        Best next action
                      </div>
                      <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                        {ghostContext.recommended_next_action}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'white',
                        border: '1px solid #e7edf4',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 6 }}>
                        Client reply guidance
                      </div>
                      <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                        {ghostContext.client_reply_guidance}
                      </div>
                    </div>

                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: ghostScope.bg,
                        border: `1px solid ${ghostScope.text}`,
                        color: ghostScope.text,
                      }}
                    >
                      <div style={{ fontSize: '0.78rem', fontWeight: 700, textTransform: 'uppercase', marginBottom: 6 }}>
                        Scope call
                      </div>
                      <div style={{ fontWeight: 700, marginBottom: 6 }}>{ghostScope.label}</div>
                      <div style={{ fontSize: '0.84rem', lineHeight: 1.6 }}>{ghostContext.scope_reason}</div>
                    </div>
                  </div>

                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: 10,
                      background: '#fcfcfd',
                      border: '1px solid #eceef2',
                    }}
                  >
                    <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 6 }}>
                      Lifecycle signal
                    </div>
                    <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                      <strong style={{ color: '#111827' }}>What matters:</strong> {ghostContext.lifecycle_signal}
                    </div>
                    <div className="admin-table-muted" style={{ lineHeight: 1.7, marginTop: 4 }}>
                      <strong style={{ color: '#111827' }}>Lifecycle next step:</strong> {ghostContext.lifecycle_next_step}
                    </div>

                    {ghostContext.linked_assessment && (
                      <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <span className="ticket-platform">Assessment: {ghostContext.linked_assessment.status}</span>
                        <span className="ticket-platform">Urgency: {ghostContext.linked_assessment.urgency}</span>
                        <span className="ticket-platform">Team size: {ghostContext.linked_assessment.team_size_range}</span>
                      </div>
                    )}
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'white',
                        border: '1px solid #e7edf4',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 8 }}>
                        Similar past issues
                      </div>

                      {ghostContext.similar_tickets?.length > 0 ? (
                        <div style={{ display: 'grid', gap: 8 }}>
                          {ghostContext.similar_tickets.map((item) => (
                            <div key={item.id} style={{ paddingBottom: 8, borderBottom: '1px solid #f0ede8' }}>
                              <div style={{ fontWeight: 600, fontSize: '0.84rem', color: '#111827' }}>
                                {item.ticket_number ? `KIT-${item.ticket_number}` : item.id.slice(0, 8)} — {item.title}
                              </div>
                              <div className="admin-table-muted" style={{ fontSize: '0.82rem', lineHeight: 1.6 }}>
                                {item.summary || 'No summary available'}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="admin-table-muted">No strong similar-ticket signals found yet.</div>
                      )}
                    </div>

                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: 'white',
                        border: '1px solid #e7edf4',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 8 }}>
                        Knowledge signal
                      </div>

                      {publishedArticle ? (
                        <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                          This ticket already has a published knowledge article.
                          <br />
                          <a href={`/admin/kb/published/${publishedArticle.id}`}>Open published article</a>
                        </div>
                      ) : kbDraftRecord ? (
                        <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                          A structured KB/SOP draft exists in the drafts table for this ticket.
                          <br />
                          Draft title: {kbDraftRecord.title}
                        </div>
                      ) : ghostContext.kb_signal?.has_kb_draft ? (
                        <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                          A legacy KB/SOP note exists on this ticket, but no structured draft record has been detected yet.
                        </div>
                      ) : (
                        <div className="admin-table-muted" style={{ lineHeight: 1.7 }}>
                          No KB/SOP draft exists for this ticket yet.
                          {['resolved', 'closed'].includes(status)
                            ? ' This ticket is eligible for draft generation.'
                            : ' Generate one after the request is resolved if it is reusable.'}
                        </div>
                      )}
                    </div>
                  </div>

                  {ghostContext.published_knowledge?.length > 0 && (
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 10,
                        background: '#f8fbff',
                        border: '1px solid #dbeafe',
                      }}
                    >
                      <div className="admin-table-title" style={{ fontSize: '0.82rem', marginBottom: 8 }}>
                        Published knowledge candidates
                      </div>

                      <div style={{ display: 'grid', gap: 8 }}>
                        {ghostContext.published_knowledge.map((item) => (
                          <div key={item.id}>
                            <a href={`/admin/kb/published/${item.id}`} className="admin-table-title">
                              {item.title}
                            </a>
                            <div className="admin-table-muted" style={{ lineHeight: 1.6 }}>
                              {item.summary || 'No summary available'}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="admin-table-muted">Ghost context is not available yet.</div>
              )}
            </div>

            <div
              style={{
                marginBottom: 16,
                padding: '12px 14px',
                borderRadius: 10,
                background: '#f8fafc',
                border: '1px solid #e7edf4',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                <h3 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 600 }}>AI Triage Snapshot</h3>
                <span className="admin-table-muted">Confidence {aiConfidence}</span>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                <span className="ticket-platform">Category: {toLabel(ticket.ai_category, CATEGORY_LABELS)}</span>
                <span className="ticket-platform">Priority: {toLabel(ticket.ai_priority_recommendation)}</span>
                <span className="ticket-platform">Difficulty: {toLabel(ticket.ai_difficulty)}</span>
                <span className="ticket-platform">Est. time: {ticket.ai_estimated_time || '—'}</span>
                <span className="ticket-platform">Access needed: {boolLabel(ticket.ai_access_needed)}</span>
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {ticket.ai_can_auto_resolve === true && (
                  <span className="admin-status-badge" style={{ background: '#10b9811c', color: '#10b981' }}>
                    Auto-resolve eligible
                  </span>
                )}
                {ticket.ai_project_flag === true && (
                  <span className="admin-status-badge" style={{ background: '#f59e0b1f', color: '#b45309' }}>
                    Project / Scoped
                  </span>
                )}
                {ticket.ai_escalation_needed === true && (
                  <span className="admin-status-badge" style={{ background: '#ef44441f', color: '#b91c1c' }}>
                    Escalation needed
                  </span>
                )}
              </div>

              {ticket.ai_summary && (
                <div style={{ marginTop: 10, fontSize: '0.86rem', color: '#1f2937' }}>
                  <strong>AI summary:</strong> {ticket.ai_summary}
                </div>
              )}
            </div>

            {showCoach && ghostData?.coach && (
              <div className="admin-card" style={{ marginBottom: 16, border: '1px solid #e7dcfa', background: '#fcfaff' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                  <h3 style={{ margin: 0, fontSize: '1rem' }}>Ghost Coach Guidance</h3>
                  <button type="button" className="admin-btn-small" onClick={() => setShowCoach(false)}>
                    Hide
                  </button>
                </div>

                <div style={{ display: 'grid', gap: 10 }}>
                  <div>
                    <div className="admin-table-title" style={{ fontSize: '0.82rem' }}>Recommended tone</div>
                    <div className="admin-table-muted">{ghostData.coach.tone || 'Professional and clear'}</div>
                  </div>

                  <div>
                    <div className="admin-table-title" style={{ fontSize: '0.82rem' }}>Actionable next steps</div>
                    <ul style={{ margin: '6px 0 0 18px', padding: 0, color: 'var(--ink-muted)', fontSize: '0.86rem' }}>
                      {(ghostData.coach.next_steps || []).length > 0 ? (
                        ghostData.coach.next_steps.map((step, idx) => <li key={`${step}-${idx}`}>{step}</li>)
                      ) : (
                        <li>Confirm root cause and share a concrete resolution plan.</li>
                      )}
                    </ul>
                  </div>

                  {ghostData.coach.internal_note && (
                    <div>
                      <div className="admin-table-title" style={{ fontSize: '0.82rem' }}>Internal note suggestion</div>
                      <div className="admin-table-muted">{ghostData.coach.internal_note}</div>
                    </div>
                  )}

                  {ghostData.coach.escalation_reason && (
                    <div style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #f8d4d4', background: '#fff5f5', color: '#b42318', fontSize: '0.86rem' }}>
                      <strong>Escalation reason:</strong> {ghostData.coach.escalation_reason}
                    </div>
                  )}
                </div>
              </div>
            )}

            {kbDraft && (
              <div className="admin-card" style={{ marginBottom: 16, border: '1px solid #d6e9ff', background: '#f7fbff' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <h3 style={{ margin: 0, fontSize: '1rem' }}>KB/SOP Draft</h3>
                  <span className="admin-table-muted">
                    {kbDraftRecord ? 'Saved to kb_sop_drafts' : 'Saved as internal note'}
                  </span>
                </div>

                <div style={{ display: 'grid', gap: 8, fontSize: '0.86rem' }}>
                  <div><strong>Title:</strong> {kbDraft.title || '—'}</div>
                  <div><strong>Short summary:</strong> {kbDraft.short_summary || '—'}</div>
                  <div><strong>Problem:</strong> {kbDraft.problem || '—'}</div>
                  <div><strong>Likely cause:</strong> {kbDraft.likely_cause || '—'}</div>
                  <div><strong>Steps taken:</strong> {Array.isArray(kbDraft.steps_taken) ? kbDraft.steps_taken.join(' • ') : (kbDraft.steps_taken || '—')}</div>
                  <div><strong>Reusable fix guidance:</strong> {kbDraft.reusable_fix_guidance || '—'}</div>
                  <div><strong>Future prevention note:</strong> {kbDraft.future_prevention_note || '—'}</div>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                  {kbDraftRecord && (
                    <a href={`/admin/kb/${kbDraftRecord.id}`} className="admin-btn-small">
                      Open Draft
                    </a>
                  )}
                  {publishedArticle && (
                    <a href={`/admin/kb/published/${publishedArticle.id}`} className="admin-btn-small">
                      Open Published Article
                    </a>
                  )}
                </div>
              </div>
            )}

            <div className="dashboard-section-header" style={{ marginBottom: 10 }}>
              <h2>Client conversation</h2>
              {deliveryError && <p role="alert" style={{ fontSize: '.82rem', color: '#b42318', lineHeight: 1.5 }}>{deliveryError}</p>}
            </div>

            <div className="admin-messages">
              {clientMessages.length === 0 ? (
                <div className="admin-empty-text">No client-facing messages yet.</div>
              ) : (
                clientMessages.map((msg) => (
                  <div key={msg.id} className={`admin-message ${msg.sender_type}`}>
                    <div className="admin-message-header">
                      <span className="admin-message-sender">
                        {msg.sender?.full_name ||
                          (msg.sender_type === 'ai'
                            ? 'AutoResolve AI'
                            : msg.sender_type === 'system'
                            ? 'System'
                            : 'Unknown')}
                      </span>
                      <span className={`admin-message-badge ${msg.sender_type}`}>{msg.sender_type}</span>
                      {msg.ai_generated && <span className="admin-message-badge ai">AI Generated</span>}
                      <span className="admin-message-time">{formatTime(msg.created_at)}</span>
                    </div>
                    <div className="admin-message-body">{msg.body}</div>
                  </div>
                ))
              )}
              <div ref={messagesEndRef} />
            </div>

            {ticket && (
              <div className="admin-reply-box" style={{ marginTop: 16 }}>
                <form onSubmit={handleReply}>
                  <textarea
                    value={reply}
                    disabled={sending || replyUnconfirmed}
                    onChange={(e) => { setReply(e.target.value); writeSupportState(supportStorage(), staffKey('reply-draft'), { message: e.target.value }) }}
                    placeholder="Send a clear update to the client. Tip: use Ghost actions, follow-up drafts, or Ghost Admin + Coach."
                    rows={4}
                    className="admin-reply-input"
                  />

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                    {FOLLOW_UP_DRAFT_TYPES.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        className="admin-btn-small"
                        onClick={() => handleGenerateFollowUpDraft(item.key)}
                        disabled={followUpLoading}
                      >
                        {followUpLoading && lastFollowUpType === item.key ? 'Drafting...' : item.label}
                      </button>
                    ))}
                  </div>

                  {suggestedFollowUpStatus && (
                    <div style={{ marginBottom: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span className="admin-table-muted">Suggested status after this update:</span>
                      <span
                        className="admin-status-badge"
                        style={{
                          background: `${STATUS_COLORS[suggestedFollowUpStatus] || '#8a8a8a'}18`,
                          color: STATUS_COLORS[suggestedFollowUpStatus] || '#8a8a8a',
                        }}
                      >
                        {toLabel(suggestedFollowUpStatus, STATUS_LABELS)}
                      </span>
                      {status !== suggestedFollowUpStatus && (
                        <button
                          type="button"
                          className="admin-btn-small"
                          onClick={() => handleStatusChange(suggestedFollowUpStatus)}
                          disabled={updating}
                        >
                          Apply Suggested Status
                        </button>
                      )}
                    </div>
                  )}

                  <div className="admin-reply-actions">
                    <button type="submit" className="admin-btn-primary" disabled={sending || !reply.trim()}>
                      {sending ? 'Saving...' : replyUnconfirmed ? 'Retry saved reply safely' : 'Send reply & take over'}
                    </button>

                    {status !== 'resolved' && (
                      <button type="button" className="admin-btn-success" onClick={() => handleStatusChange('resolved')} disabled={updating}>
                        Resolve Request
                      </button>
                    )}
                  </div>
                </form>
              </div>
            )}
          </div>

          <div className="admin-card" style={{ marginTop: 16 }}>
            <div className="dashboard-section-header" style={{ marginBottom: 10 }}>
              <h2>Internal notes</h2>
            </div>

            <form onSubmit={handleSaveInternalNote} style={{ marginBottom: 14 }}>
              <textarea
                value={internalNote}
                disabled={savingNote || noteUnconfirmed}
                onChange={(e) => { setInternalNote(e.target.value); writeSupportState(supportStorage(), staffKey('note-draft'), { message: e.target.value }) }}
                placeholder="Capture internal context, handoff notes, blockers, or risks."
                rows={3}
                className="admin-reply-input"
              />
              <div className="admin-reply-actions">
                <button type="submit" className="admin-btn-small" disabled={savingNote || !internalNote.trim()}>
                  {savingNote ? 'Saving...' : noteUnconfirmed ? 'Retry saved note safely' : 'Add Internal Note'}
                </button>
              </div>
            </form>

            <div className="admin-messages" style={{ maxHeight: 280 }}>
              {internalNotes.length === 0 ? (
                <div className="admin-empty-text">No internal notes yet.</div>
              ) : (
                internalNotes.map((msg) => (
                  <div key={msg.id} className="admin-message agent" style={{ background: '#fbfbfd' }}>
                    <div className="admin-message-header">
                      <span className="admin-message-sender">{msg.sender?.full_name || 'Team Member'}</span>
                      <span className="admin-message-badge system">internal</span>
                      <span className="admin-message-time">{formatTime(msg.created_at)}</span>
                    </div>
                    <div className="admin-message-body">{msg.body}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="admin-ticket-sidebar">
          <div className="admin-card">
            <h4 className="admin-card-section-title">Request controls</h4>
            <div style={{ padding: 12, background: '#f4f8f6', border: '1px solid #dbe7df', borderRadius: 8, marginBottom: 14 }}>
              <strong style={{ fontSize: '.85rem' }}>{!supportSnapshot?.conversation ? 'Ownership unavailable' : supportSnapshot.conversation.controlMode === 'human' ? 'Human handling' : 'AI handling'}</strong>
              <p style={{ fontSize: '.78rem', lineHeight: 1.5, color: 'var(--ink-muted)', margin: '6px 0 10px' }}>{supportSnapshot?.work?.customerSummary || 'Take over to own the conversation and stop new AI actions. A public reply also takes over.'}</p>
              <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                <button type="button" className="admin-btn-small" disabled={updating || !supportSnapshot?.conversation} onClick={handleAssignToMe}>Take over</button>
                {supportSnapshot?.conversation?.controlMode === 'human' && <button type="button" className="admin-btn-small" disabled={updating} onClick={() => staffAction('return_to_ai')}>Return to AI</button>}
              </div>
            </div>
            {controlError && <p role="alert" style={{ fontSize: '.8rem', color: '#b42318', lineHeight: 1.5 }}>{controlError}</p>}
            {pendingStaffAction && <button type="button" className="admin-btn-small" disabled={updating} onClick={() => staffAction(pendingStaffAction.payload.action, {}, pendingStaffAction)}>Retry saved control action</button>}
            <label style={{ display: 'grid', gap: 6, marginBottom: 14, fontSize: '.78rem', color: 'var(--ink-muted)' }}>
              Resolution evidence
              <textarea value={resolutionNote} onChange={e => setResolutionNote(e.target.value)} rows={3} className="admin-reply-input" placeholder="What was changed, what was checked, and the observed result." />
              <span>Required when resolving or closing unless a verified outcome is already recorded.</span>
            </label>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Status</span>
              <select value={status} onChange={(e) => handleStatusChange(e.target.value)} className="admin-detail-select" disabled={updating}>
                <option value="open">Open</option>
                <option value="in_progress">In Progress</option>
                <option value="waiting_on_client">Waiting on Client</option>
                <option value="resolved">Resolved</option>
                <option value="closed">Closed</option>
              </select>
            </div>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Priority</span>
              <select value={priority} onChange={(e) => handlePriorityChange(e.target.value)} className="admin-detail-select" disabled={updating}>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Assigned</span>
              <div>
                {ticket.assigned_to === currentUser?.id ? (
                  <span className="admin-detail-value" style={{ color: 'var(--teal)' }}>You</span>
                ) : ticket.assigned_to ? (
                  <span className="admin-detail-value">Agent assigned</span>
                ) : (
                  <button className="admin-btn-small" onClick={handleAssignToMe} disabled={updating}>Assign to me</button>
                )}
              </div>
            </div>
          </div>

          <TechnicianActivity ticketId={id} />

          <div className="admin-card" style={{ marginTop: 16 }}>
            <h4 className="admin-card-section-title">Knowledge workflow</h4>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Structured draft</span>
              <span className="admin-detail-value">{kbDraftRecord ? 'Yes' : 'No'}</span>
            </div>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Published article</span>
              <span className="admin-detail-value">{publishedArticle ? 'Yes' : 'No'}</span>
            </div>

            {kbDraftRecord && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                <a href={`/admin/kb/${kbDraftRecord.id}`} className="admin-btn-small">
                  Open Draft
                </a>
                <button type="button" className="admin-btn-small" onClick={handlePublishKBDraft} disabled={publishLoading || !['resolved', 'closed'].includes(status)} title={!['resolved', 'closed'].includes(status) ? 'Record the verified resolution before publishing knowledge.' : undefined}>
                  {publishLoading ? 'Publishing...' : publishedArticle ? 'Update Article' : 'Publish Draft'}
                </button>
              </div>
            )}

            {publishedArticle && (
              <div style={{ marginTop: 8 }}>
                <a href={`/admin/kb/published/${publishedArticle.id}`} className="admin-btn-small">
                  Open Article
                </a>
              </div>
            )}
          </div>

          <div className="admin-card" style={{ marginTop: 16 }}>
            <h4 className="admin-card-section-title">Ticket details</h4>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Category</span>
              <span className="admin-detail-value">{toLabel(ticket.category, CATEGORY_LABELS)}</span>
            </div>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Platform</span>
              <span className="admin-detail-value">{ticket.platform || '—'}</span>
            </div>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Created by</span>
              <span className="admin-detail-value">{ticket.creator?.full_name || 'Unknown'}</span>
            </div>
          </div>

          <div className="admin-card" style={{ marginTop: 16 }}>
            <h4 className="admin-card-section-title">AI triage details</h4>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Email</span>
              <span className="admin-detail-value">{ticket.creator?.email || '—'}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Opened</span>
              <span className="admin-detail-value">{formatTime(ticket.created_at)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Last updated</span>
              <span className="admin-detail-value">{formatTime(ticket.updated_at || ticket.created_at)}</span>
            </div>
          </div>

          <div className="admin-card" style={{ marginTop: 16 }}>
            <h4 className="admin-card-section-title">AI triage details</h4>

            <div className="admin-detail-row">
              <span className="admin-detail-label">Category</span>
              <span className="admin-detail-value">{toLabel(ticket.ai_category, CATEGORY_LABELS)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Priority recommendation</span>
              <span className="admin-detail-value">{toLabel(ticket.ai_priority_recommendation)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Difficulty</span>
              <span className="admin-detail-value">{toLabel(ticket.ai_difficulty)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Estimated time</span>
              <span className="admin-detail-value">{ticket.ai_estimated_time || '—'}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Access needed</span>
              <span className="admin-detail-value">{boolLabel(ticket.ai_access_needed)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Auto-resolve eligible</span>
              <span className="admin-detail-value">{boolLabel(ticket.ai_can_auto_resolve)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Project / Scoped</span>
              <span className="admin-detail-value">{boolLabel(ticket.ai_project_flag)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Escalation needed</span>
              <span className="admin-detail-value">{boolLabel(ticket.ai_escalation_needed)}</span>
            </div>
            <div className="admin-detail-row">
              <span className="admin-detail-label">Confidence</span>
              <span className="admin-detail-value">{aiConfidence}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
