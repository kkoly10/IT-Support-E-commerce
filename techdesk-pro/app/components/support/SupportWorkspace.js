'use client'

import { useCallback, useEffect, useState } from 'react'
import { createClient } from '../../../lib/supabase/client'
import { conversationPresentation, supportRequest } from '../../../lib/support-thread-client.mjs'
import SupportThread from './SupportThread'
import styles from './support.module.css'

const supabase = createClient()

export default function SupportWorkspace() {
  const [userId, setUserId] = useState(null)
  const [conversationId, setConversationId] = useState(null)
  const [conversations, setConversations] = useState([])
  const [error, setError] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [ready, setReady] = useState(false)
  const loadHistory = useCallback(async () => {
    try {
      const data = await supportRequest('/api/support/conversations')
      setConversations(data.conversations || []); setHistoryError('')
    } catch (err) { setHistoryError(err.message) }
  }, [])
  useEffect(() => {
    let active = true
    const restoreLocation = () => setConversationId(new URLSearchParams(window.location.search).get('conversation'))
    restoreLocation()
    supabase.auth.getUser().then(({ data, error: authError }) => {
      if (!active) return
      if (authError || !data.user) setError('Sign in again to open your saved conversations.')
      else { setUserId(data.user.id); loadHistory() }
      setReady(true)
    }).catch(() => { if (active) { setError('We could not verify your sign-in. Reload the page to retry.'); setReady(true) } })
    window.addEventListener('popstate', restoreLocation)
    const timer = setInterval(() => { if (!document.hidden && active) loadHistory() }, 12000)
    return () => { active = false; clearInterval(timer); window.removeEventListener('popstate', restoreLocation) }
  }, [loadHistory])
  function selectConversation(id) {
    setConversationId(id); setHistoryOpen(false)
    const url = new URL(window.location.href)
    if (id) url.searchParams.set('conversation', id)
    else url.searchParams.delete('conversation')
    window.history.pushState({}, '', url)
  }
  function createdConversation(id) { selectConversation(id); loadHistory() }
  if (!ready) return <p role="status" className="portal-page-loading">Opening your conversations…</p>
  if (error) return <div className={styles.inlineError} role="alert">{error} <a href="/login">Sign in</a></div>
  return <div className={styles.workspace}>
    <div className={styles.workspaceHeading}><div><p className={styles.eyebrow}>YOUR IT SUPPORT</p><h1>Atlas &amp; support</h1><p>Ask, follow the work, and pick up where you left off.</p></div>
      <button type="button" className={styles.newConversation} onClick={() => selectConversation(null)}>+ New conversation</button>
    </div>
    <div className={styles.workspaceGrid}>
      <aside className={`${styles.history} ${historyOpen ? styles.historyOpen : ''}`} aria-label="Conversation history">
        <button type="button" className={styles.historyToggle} onClick={() => setHistoryOpen(value => !value)} aria-expanded={historyOpen}>Your conversations <span aria-hidden="true">{historyOpen ? '−' : '+'}</span></button>
        <h2 className={styles.historyTitle}>Your conversations</h2>
        <div className={styles.historyList}>
          {historyError && <p role="alert" className={styles.error}>{historyError} <button type="button" onClick={loadHistory}>Retry</button></p>}
          {!conversations.length && !historyError && <p className={styles.historyEmpty}>Your saved conversations will appear here.</p>}
          {conversations.map(item => {
            const display = conversationPresentation({ conversation: item, ticket: item.ticket })
            return <button type="button" key={item.id} aria-current={item.id === conversationId ? 'page' : undefined}
            className={`${styles.historyItem} ${item.id === conversationId ? styles.selected : ''}`} onClick={() => selectConversation(item.id)}>
            <strong>{display.title || 'Support conversation'}</strong><span>{item.ticket?.ticketNumber ? `KIT-${item.ticket.ticketNumber} · ` : ''}{display.statusLabel}</span>
            {item.updatedAt && <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}</time>}
          </button>})}
        </div>
      </aside>
      <SupportThread key={conversationId || 'new'} conversationId={conversationId} userId={userId} onConversation={createdConversation} />
    </div>
  </div>
}
