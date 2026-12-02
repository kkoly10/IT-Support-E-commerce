'use client'

import { useState, useEffect, useMemo } from 'react'
import { createClient } from '../../../../lib/supabase/client'
import { useRouter } from 'next/navigation'
import { CATEGORY_LABELS, REQUEST_CATEGORY_OPTIONS, normalizeRequestCategory } from '../../../../lib/support-ui'
import { createTicketSubmission } from '../../../../lib/support-submission.mjs'

export default function NewTicketPage() {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('')
  const [priority, setPriority] = useState('medium')
  const [platform, setPlatform] = useState('')
  const [files, setFiles] = useState([])
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [userId, setUserId] = useState(null)
  const [orgId, setOrgId] = useState(null)
  const [savedTicketId, setSavedTicketId] = useState(null)

  const router = useRouter()
  const supabase = useMemo(() => createClient(), [])
  const submitRequest = useMemo(() => createTicketSubmission({
    async save({ fields }) {
      const { data: ticket, error: ticketErr } = await supabase
        .from('tickets')
        .insert(fields)
        .select()
        .single()

      if (ticketErr) throw ticketErr
      return ticket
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

      // Optional AI work cannot invalidate the ticket already saved above.
      try {
        const workflowRes = await fetch('/api/ai/post-create-ticket', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticketId: ticket.id }),
        })
        if (!workflowRes.ok) console.warn('Post-create AI workflow returned non-OK status. Ticket was still created.')
      } catch (workflowError) {
        console.warn('Post-create AI workflow was unavailable. Ticket was still created.', workflowError)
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

  async function handleSubmit(e) {
    e.preventDefault()
    if (loading || savedTicketId) return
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
          organization_id: orgId,
          created_by: userId,
        },
        attachments: files,
      })
    } catch (err) {
      console.error('Error creating support request:', err)
      setError(err.message || 'Failed to create support request')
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
        Describe your issue and our support team will review it. AI may help organize the
        request and prepare guidance for review. You can follow updates and reply from
        the request conversation.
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

          <div className="form-group">
            <label>Attachments (optional)</label>
            <input
              type="file"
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

          <button
            type="submit"
            className="auth-submit"
            disabled={loading || Boolean(savedTicketId) || !title || !description || !category}
            style={{ marginTop: 8 }}
          >
            {savedTicketId ? 'Request saved' : loading ? 'Submitting...' : 'Submit Support Request'}
          </button>
        </form>
      </div>
    </div>
  )
}
