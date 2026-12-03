'use client'

import { useEffect, useState } from 'react'
import { supportRequest } from '../../../lib/support-thread-client.mjs'

const humanize = value => value ? String(value).replaceAll('_', ' ') : 'Not recorded'
const time = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'Time not recorded'

export default function TechnicianActivity({ ticketId }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    async function load() {
      try {
        const result = await supportRequest(`/api/support/admin?ticketId=${encodeURIComponent(ticketId)}`, { signal: controller.signal })
        if (active) { setData(result); setError('') }
      } catch (err) { if (active) setError(err.message) }
    }
    load()
    const timer = setInterval(() => { if (!document.hidden) load() }, 10000)
    return () => { active = false; controller.abort(); clearInterval(timer) }
  }, [ticketId, refresh])

  const jobs = Array.isArray(data?.jobs) ? data.jobs : []
  return (
    <section className="admin-card" aria-label="Technician activity" style={{ marginTop: 16, minWidth: 0 }}>
      <div style={{ display: 'flex', gap: 10, justifyContent: 'space-between', alignItems: 'center' }}>
        <h4 className="admin-card-section-title" style={{ margin: 0 }}>Technician activity</h4>
        <button type="button" className="admin-btn-small" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
      </div>
      {error && <p role="alert" style={{ color: '#b42318', fontSize: '.8rem', lineHeight: 1.5 }}>{error}{data ? ' The activity below may be out of date.' : ''}</p>}
      {!data && !error && <p style={{ fontSize: '.8rem', color: 'var(--ink-muted)' }}>Loading recorded activity…</p>}
      {data && <>
        <p style={{ fontSize: '.78rem', lineHeight: 1.5, color: 'var(--ink-muted)' }}>
          {data.connectionConfigured ? 'Device execution connection configured.' : 'Device execution is not configured. Review the recorded blocker before handing work back to AI.'}
        </p>
        {!jobs.length && <p style={{ fontSize: '.8rem', color: 'var(--ink-muted)' }}>No technician runs have been recorded for this request.</p>}
        <div style={{ display: 'grid', gap: 10 }}>
          {jobs.map(job => <article key={job.id} style={{ padding: 10, border: '1px solid var(--border, #e3e9e6)', borderRadius: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: '.78rem' }}>
              <strong>{humanize(job.state)}</strong><span>· {humanize(job.phase)}</span>
            </div>
            {job.customerSummary && <p style={{ margin: '7px 0', fontSize: '.8rem', lineHeight: 1.5 }}>{job.customerSummary}</p>}
            {job.code && <p style={{ margin: '7px 0', fontSize: '.76rem', overflowWrap: 'anywhere' }}>Recorded code: <code>{job.code}</code></p>}
            <p style={{ margin: '7px 0', fontSize: '.72rem', color: 'var(--ink-muted)' }}>{Number.isFinite(job.attempts) ? `${job.attempts} attempt${job.attempts === 1 ? '' : 's'} · ` : ''}{time(job.updatedAt)}</p>
            {job.evidence != null && <details style={{ fontSize: '.76rem' }}>
              <summary style={{ cursor: 'pointer' }}>Recorded evidence · staff only</summary>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 300, overflow: 'auto', background: '#f5f7f6', padding: 8, borderRadius: 6, lineHeight: 1.5 }}>{JSON.stringify(job.evidence, null, 2)}</pre>
            </details>}
          </article>)}
        </div>
      </>}
    </section>
  )
}
