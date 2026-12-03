'use client'

import { useState, useEffect, useMemo } from 'react'
import { createClient } from '../../../../lib/supabase/client'
import { useRouter } from 'next/navigation'
import { CATEGORY_LABELS, REQUEST_CATEGORY_OPTIONS, normalizeRequestCategory } from '../../../../lib/support-ui'
import { createTicketSubmission } from '../../../../lib/support-submission.mjs'
import { readSupportState, submitSupportCommand, supportStorage } from '../../../../lib/support-thread-client.mjs'

export default function NewTicketPage() {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('')
  const [priority, setPriority] = useState('medium')
  const [platform, setPlatform] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [computers, setComputers] = useState([])
  const [computerError, setComputerError] = useState(null)
  const [files, setFiles] = useState([])
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [userId, setUserId] = useState(null)
  const [orgId, setOrgId] = useState(null)
  const [savedTicketId, setSavedTicketId] = useState(null)
  const [pendingDelivery, setPendingDelivery] = useState(false)

  const router = useRouter()
  const supabase = useMemo(() => createClient(), [])
  const submitRequest = useMemo(() => createTicketSubmission({
    async save({ fields }) {
      const data = await submitSupportCommand({
        storage: supportStorage(), key: `kocre:support:${fields.created_by}:ticket-form`,
        path: '/api/support/tickets',
        payload: {
          title: fields.title.trim(), description: fields.description.trim(), category: fields.category,
          priority: fields.priority, platform: fields.platform, deviceId: fields.device_id || null,
        },
        validateReceipt: receipt => Boolean(receipt.ticket?.id && receipt.conversation?.id),
        signal: AbortSignal.timeout(30000),
      })
      setPendingDelivery(false)
      return data.ticket
    },
    async afterSave(ticket, { fields, attachments }) {
      const failedUploads = []
      for (const [index, file] of attachments.entries()) {
        try {
          const safeName = file.name.replace(/[^\w.-]+/g, '_')
          const filePath = `${fields.organization_id}/${ticket.id}/${Date.now()}-${index}-${safeName}`
          const { error: uploadErr } = await supabase.storage
            .from('ticket-attachments')
            .upload(filePath, file)
          if (uploadErr) throw uploadErr

          const { error: attachErr } = await supabase.from('ticket_attachments').insert({
            ticket_id: ticket.id,
            file_name: file.name,
            file_path: filePath,
            file_size: file.size,
            mime_type: file.type,
            uploaded_by: fields.created_by,
          })
          if (attachErr) throw attachErr
        } catch (uploadError) {
          console.error('Attachment upload failed:', uploadError)
          failedUploads.push(file.name)
        }
      }

      return { failedUploads }
    },
  }), [supabase])

  useEffect(() => {
    let cancelled = false

    async function loadContext(user) {
      if (!user || cancelled) return
      setUserId(user.id)

      const { data: profile } = await supabase
        .from('profiles')
        .select('organization_id')
        .eq('id', user.id)
        .maybeSingle()

      if (!cancelled && profile) setOrgId(profile.organization_id)
    }

    // Initial load — auth may or may not be hydrated yet.
    supabase.auth.getUser().then(({ data }) => loadContext(data?.user))

    // Defense against the hydration race: if the cookie arrives later (or the
    // user signs in in another tab), pick it up so the submit button doesn't
    // stay disabled forever on a "Please wait" message.
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) loadContext(session.user)
    })

    return () => {
      cancelled = true
      sub.subscription.unsubscribe()
    }
  }, [supabase])

  useEffect(() => {
    if (!userId) return
    const saved = readSupportState(supportStorage(), `kocre:support:${userId}:ticket-form`)
    if (saved?.payload) {
      const fields = saved.payload
      setTitle(fields.title || ''); setDescription(fields.description || '')
      setCategory(fields.category || 'helpdesk'); setPriority(fields.priority || 'medium'); setPlatform(fields.platform || '')
      setDeviceId(fields.deviceId || '')
      setPendingDelivery(true)
    }
    let cancelled = false
    const selected = saved?.payload ? (saved.payload.deviceId || '') : (new URL(window.location.href).searchParams.get('deviceId') || '')
    if (selected) setDeviceId(selected)
    fetch('/api/computers', { cache: 'no-store', signal: AbortSignal.timeout(15000) })
      .then(async response => {
        const data = await response.json()
        if (!response.ok || !Array.isArray(data.computers)) throw new Error('Computer list unavailable')
        if (cancelled) return
        const available = data.computers.filter(computer => computer.status === 'verified')
        setComputers(available)
        if (selected && !available.some(computer => computer.deviceId === selected) && !saved?.payload) setComputerError('This computer is no longer available. Choose a computer or select a general support request.')
      })
      .catch(() => { if (!cancelled) setComputerError('The computer list could not be loaded. Refresh to try again, or choose a general support request.') })
    return () => { cancelled = true }
  }, [userId])

  async function handleSubmit(e) {
    e.preventDefault()
    if (loading || savedTicketId) return
    if (computerError && deviceId && !pendingDelivery) return
    if (!title.trim() || !description.trim() || !category) return
    if (!userId || !orgId) {
      setError('Please wait a moment while your account context loads, then retry.')
      return
    }

    setLoading(true)
    setError(null)

    let result
    try {
      result = await submitRequest({
        fields: {
          title,
          description,
          category: normalizeRequestCategory(category),
          priority,
          platform: platform || null,
          device_id: deviceId || null,
          organization_id: orgId,
          created_by: userId,
        },
        attachments: files,
      })
    } catch (err) {
      console.error('Error creating support request:', err)
      setError(err.message || 'Failed to create support request')
      setPendingDelivery(Boolean(readSupportState(supportStorage(), `kocre:support:${userId}:ticket-form`)))
      setLoading(false)
      return
    }

    const { ticket, failedUploads = [], postSaveError } = result
    setSavedTicketId(ticket.id)
    if (postSaveError) console.warn('Support request saved, but optional follow-up work failed.', postSaveError)

    if (failedUploads.length > 0) {
      // The request itself was created — warn instead of silently dropping files.
      alert(
        `Your request was created, but these attachments failed to upload: ${failedUploads.join(', ')}. ` +
        'Please mention this in a reply on the request so our team can collect them.'
      )
    }

    try {
      router.push(`/portal/tickets/${ticket.id}`)
    } catch (navigationError) {
      console.error('Could not open saved support request:', navigationError)
      // Leave the saved-request link visible; the insert must not be retried.
      setLoading(false)
    }
  }

  return (
    <div>
      <a href="/portal/tickets" className="new-ticket-back">
        ← Back to Support Requests
      </a>

      <h1 style={{ fontSize: '1.4rem', marginBottom: 4 }}>New Support Request</h1>
      <p style={{ color: 'var(--ink-muted)', fontSize: '0.88rem', marginBottom: 24 }}>
        Describe the issue here, or <a href="/portal/atlas">start a conversation with Atlas</a>.
        Your saved request keeps its conversation, progress, and support handoff together.
      </p>

      <div
        style={{
          background: 'white',
          border: '1px solid var(--border)',
          borderRadius: 12,
          padding: 24,
        }}
      >
        <form onSubmit={handleSubmit}>
          {savedTicketId && (
            <p role="status" style={{ marginBottom: 16, color: 'var(--teal)' }}>
              Your support request is saved. <a href={`/portal/tickets/${savedTicketId}`}>Open your request →</a>
            </p>
          )}
          {error && (
            <div
              role="alert"
              style={{
                background: '#fee',
                color: '#c00',
                padding: '10px 14px',
                borderRadius: 8,
                marginBottom: 16,
                fontSize: '0.88rem',
              }}
            >
              {error}
            </div>
          )}

          {pendingDelivery && <p role="status" style={{ padding: 12, borderRadius: 8, background: '#fffaf0', color: '#755922', fontSize: '.85rem' }}>
            The previous submission is awaiting confirmation. Retry safely below; the same request ID will be used. If you reloaded, select any attachments again before retrying.
          </p>}
          <fieldset disabled={loading || pendingDelivery || Boolean(savedTicketId)} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <div className="form-group">
            <label htmlFor="computer">Computer (optional)</label>
            <select id="computer" value={deviceId} onChange={event => { setDeviceId(event.target.value); setComputerError(null) }}>
              <option value="">General support request</option>
              {deviceId && !computers.some(computer => computer.deviceId === deviceId) && <option value={deviceId} disabled>Selected computer — checking availability</option>}
              {computers.map(computer => <option key={computer.deviceId} value={computer.deviceId}>{computer.name}</option>)}
            </select>
            {computerError && <p role="alert" style={{ color: '#9c381f', fontSize: '.83rem', marginTop: 6 }}>{computerError}</p>}
            <p style={{ color: 'var(--ink-muted)', fontSize: '.8rem', marginTop: 6 }}>Choose the computer this request is about, or <a href="/portal/computers">set up a computer</a>.</p>
          </div>
          <div className="form-group">
            <label htmlFor="title">Title *</label>
            <input
              id="title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Brief summary of your issue"
              required
            />
          </div>

          <div className="form-group">
            <label htmlFor="description">Description *</label>
            <textarea
              id="description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Provide as much detail as possible — what happened, what you expected, any error messages, and which account or tool is affected."
              rows={5}
              required
            />
          </div>

          <div className="portal-form-row">
            <div className="form-group">
              <label htmlFor="category">Category *</label>
              <select
                id="category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                required
              >
                <option value="">Select category</option>
                {REQUEST_CATEGORY_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {CATEGORY_LABELS[option] || option}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-group">
              <label htmlFor="priority">Priority</label>
              <select
                id="priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>
          </div>

          <div className="form-group">
            <label htmlFor="platform">Platform (optional)</label>
            <select
              id="platform"
              value={platform}
              onChange={(e) => setPlatform(e.target.value)}
            >
              <option value="">Select if applicable</option>
              <option value="google_workspace">Google Workspace</option>
              <option value="microsoft_365">Microsoft 365</option>
              <option value="slack">Slack</option>
              <option value="zoom">Zoom</option>
              <option value="notion">Notion</option>
              <option value="quickbooks">QuickBooks</option>
              <option value="dropbox">Dropbox</option>
              <option value="other">Other</option>
            </select>
          </div>

          </fieldset>
          <div className="form-group">
            <label>Attachments (optional)</label>
            <input
              type="file"
              disabled={loading || Boolean(savedTicketId)}
              multiple
              accept=".pdf,.png,.jpg,.jpeg,.doc,.docx,.xls,.xlsx,.csv,.txt"
              onChange={(e) => setFiles(Array.from(e.target.files))}
            />
            {files.length > 0 && (
              <div style={{ marginTop: 6, fontSize: '0.82rem', color: 'var(--ink-muted)' }}>
                {files.length} file{files.length > 1 ? 's' : ''} selected
              </div>
            )}
          </div>

          <p style={{ fontSize: '.75rem', color: 'var(--ink-muted)' }}>Shared with your organization and Kocre support. Do not include passwords or sign-in codes.</p>
          <button
            type="submit"
            className="auth-submit"
            disabled={loading || Boolean(savedTicketId) || !title || !description || !category}
            style={{ marginTop: 8 }}
          >
            {savedTicketId ? 'Request saved' : loading ? 'Saving...' : pendingDelivery ? 'Retry saved request safely' : 'Submit Support Request'}
          </button>
        </form>
      </div>
    </div>
  )
}
