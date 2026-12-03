'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  acknowledgedPendingMessage, conversationPresentation, mergeSupportMessages, mergeSupportSnapshot, readSupportState, submitSupportCommand,
  supportRequest, supportStorage, workPresentation, writeSupportState,
} from '../../../lib/support-thread-client.mjs'
import styles from './support.module.css'

const ACTION_LABELS = {
  request_support: 'Open support request', request_human: 'Talk to a person',
  still_broken: 'Still broken', confirm_working: 'It works', retry_assistant: 'Retry assistant',
}
const senderLabel = message => message.senderName || ({ client: 'You / your team', agent: 'Kocre support', ai: 'Atlas', system: 'Update' }[message.senderType] || 'Kocre support')
const dateLabel = value => value ? new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''

export default function SupportThread({ conversationId = null, ticketId = null, userId, onConversation, onSnapshot, embedded = false }) {
  const [snapshot, setSnapshot] = useState(null)
  const [messages, setMessages] = useState([])
  const [draft, setDraft] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [pending, setPending] = useState(null)
  const [pendingAction, setPendingAction] = useState(null)
  const [loading, setLoading] = useState(Boolean(conversationId || ticketId))
  const [sending, setSending] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [olderLoading, setOlderLoading] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const endRef = useRef(null)
  const inputRef = useRef(null)
  const inFlight = useRef(false)
  const snapshotRef = useRef(null)
  const olderPagesLoaded = useRef(false)
  const initializedDevice = useRef(false)
  const callbacks = useRef({ onConversation, onSnapshot })
  callbacks.current = { onConversation, onSnapshot }
  const context = conversationId || (ticketId ? `ticket-${ticketId}` : 'new')
  const key = `kocre:support:${userId}:${context}`
  const pendingKey = `${key}:delivery`
  const actionKey = `${key}:action`
  const draftKey = `${key}:draft`
  const path = conversationId ? `/api/support/conversations/${conversationId}` : ticketId ? `/api/support/tickets/${ticketId}` : null

  useEffect(() => {
    if (!userId) return
    const storage = supportStorage()
    const saved = readSupportState(storage, pendingKey)
    const savedDraft = readSupportState(storage, draftKey)
    setPending(saved)
    setPendingAction(readSupportState(storage, actionKey))
    setDraft(saved?.payload?.message ?? savedDraft?.message ?? '')
    setDeviceId(saved?.payload?.deviceId || savedDraft?.deviceId || '')
  }, [userId, pendingKey, draftKey, actionKey])

  const applySnapshot = useCallback((data, { older = false } = {}) => {
    if (!data?.conversation) return
    const incoming = [...(data.messages || []), ...(data.acceptedMessage ? [data.acceptedMessage] : [])].filter(message => !message.isInternalNote)
    setMessages(previous => mergeSupportMessages(previous, incoming))
    if (older) olderPagesLoaded.current = true
    if (!initializedDevice.current) {
      initializedDevice.current = true
      setDeviceId(previous => previous || data.conversation.deviceId || '')
    }
    const next = mergeSupportSnapshot(snapshotRef.current, data, { older, preserveCursor: olderPagesLoaded.current })
    snapshotRef.current = next
    setSnapshot(next)
    if (!older) {
      const saved = readSupportState(supportStorage(), pendingKey)
      if (acknowledgedPendingMessage(saved, incoming)) {
        writeSupportState(supportStorage(), pendingKey, null)
        writeSupportState(supportStorage(), draftKey, null)
        setPending(null)
        setDraft(previous => previous.trim() === saved.payload.message.trim() ? '' : previous)
        setNotice('Your message is saved.'); setError('')
      }
      callbacks.current.onSnapshot?.(next)
    }
  }, [pendingKey, draftKey])

  const refresh = useCallback(async signal => {
    if (!path || !userId) return
    const data = await supportRequest(path, { signal })
    if (signal?.aborted) return
    applySnapshot(data); setLoadError('')
    return data
  }, [path, userId, applySnapshot])

  useEffect(() => {
    if (!path || !userId) { setLoading(false); return }
    let active = true
    const controller = new AbortController()
    setLoading(true)
    refresh(controller.signal).catch(err => { if (active) setLoadError(err.message) }).finally(() => { if (active) setLoading(false) })
    // Polling refreshes this view only; the technician runs independently.
    const poll = () => {
      if (document.hidden || !active) return
      refresh(controller.signal).catch(err => { if (active) setLoadError(err.message) })
    }
    const timer = setInterval(poll, 4000)
    window.addEventListener('focus', poll); document.addEventListener('visibilitychange', poll)
    return () => {
      active = false; controller.abort(); clearInterval(timer)
      window.removeEventListener('focus', poll); document.removeEventListener('visibilitychange', poll)
    }
  }, [path, userId, refresh])

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }) }, [messages.at(-1)?.id])

  function changeDraft(value, target = deviceId) {
    setDraft(value)
    writeSupportState(supportStorage(), draftKey, { message: value, deviceId: target })
  }

  async function send(event) {
    event?.preventDefault()
    if (!userId || inFlight.current || (!draft.trim() && !pending)) return
    inFlight.current = true; setSending(true); setError(''); setNotice('')
    const payload = pending?.payload || {
      conversationId: snapshotRef.current?.conversation?.id || conversationId,
      ticketId, message: draft.trim(), requestedAction: null, deviceId: deviceId || null,
    }
    try {
      const data = await submitSupportCommand({
        storage: supportStorage(), key: pendingKey, path: '/api/support/messages', payload, idField: 'clientMessageId',
        signal: AbortSignal.timeout(30000),
        validateReceipt: data => Boolean(data.conversation?.id && data.acceptedMessage?.id),
      })
      setPending(null); setDraft(''); writeSupportState(supportStorage(), draftKey, null)
      setNotice('Message saved. Updates will appear here.'); applySnapshot(data)
      if (!conversationId && !ticketId && data.conversation?.id) callbacks.current.onConversation?.(data.conversation.id)
      else refresh().catch(() => {})
    } catch (err) {
      setPending(readSupportState(supportStorage(), pendingKey)); setError(err.message)
    } finally {
      inFlight.current = false; setSending(false); inputRef.current?.focus()
    }
  }

  async function act(action, restored = null) {
    const current = snapshotRef.current
    if (!current?.conversation?.id || inFlight.current) return
    inFlight.current = true; setActionBusy(true); setError(''); setNotice('')
    try {
      const data = await submitSupportCommand({
        storage: supportStorage(), key: actionKey,
        path: `/api/support/conversations/${current.conversation.id}/actions`,
        payload: restored?.payload || { action, expectedRevision: current.conversation.revision },
        signal: AbortSignal.timeout(30000),
      })
      setPendingAction(null); applySnapshot(data)
      setNotice(action === 'request_human' ? 'Your request for a person is recorded.' : 'Your update is saved.')
      refresh().catch(() => {})
    } catch (err) {
      setPendingAction(readSupportState(supportStorage(), actionKey)); setError(err.message)
      if (err.status === 409) refresh().catch(() => {})
    } finally { inFlight.current = false; setActionBusy(false) }
  }

  async function loadOlder() {
    if (!snapshot?.nextBefore || !path || olderLoading) return
    setOlderLoading(true)
    try {
      const cursor = typeof snapshot.nextBefore === 'string' ? snapshot.nextBefore : JSON.stringify(snapshot.nextBefore)
      applySnapshot(await supportRequest(`${path}?before=${encodeURIComponent(cursor)}`), { older: true })
    } catch (err) { setLoadError(err.message) }
    finally { setOlderLoading(false) }
  }

  const progress = workPresentation(snapshot)
  const display = conversationPresentation(snapshot || {})
  const actions = snapshot?.availableActions || []
  const busy = sending || actionBusy
  const devices = snapshot?.devices || []
  const ticket = snapshot?.ticket

  return <section className={`${styles.thread} ${embedded ? styles.embedded : ''}`} aria-label="Support conversation">
    <header className={styles.threadHeader}>
      <div className={styles.identity}><span className={styles.avatar} aria-hidden="true">A</span><div>
        <h2>{display.title || 'Ask Atlas'}</h2><p>One conversation for this issue, from first question to resolution.</p>
      </div></div>
      {ticket && <Link className={styles.ticketLink} href={`/portal/tickets/${ticket.id}`}>
        {ticket.ticketNumber ? `KIT-${ticket.ticketNumber}` : 'Support request'} <span>{ticket.status?.replaceAll('_', ' ')}</span>
      </Link>}
    </header>
    {snapshot && <div className={styles.progress} role="status"><span className={styles.statusDot} aria-hidden="true" />
      <div><strong>{progress.label}</strong><p>{progress.summary}</p></div>
    </div>}
    {loadError && <div className={styles.inlineError} role="alert">{loadError} <button type="button" onClick={() => refresh().catch(err => setLoadError(err.message))}>Refresh updates</button></div>}
    <div className={styles.messages} role="log" aria-label="Conversation messages" aria-live="polite" aria-relevant="additions">
      {loading && !messages.length ? <p className={styles.emptyHint} role="status">Loading your saved conversation…</p> : null}
      {!loading && !messages.length && !loadError && <div className={styles.welcome}>
        <span className={styles.welcomeMark} aria-hidden="true">A</span><h3>How can we help?</h3>
        <p>Ask a question or describe what needs fixing. When you request support, this conversation becomes your support request.</p>
        <div className={styles.suggestions}>{['Something stopped working', 'Help with an account', 'Check a support request'].map(text =>
          <button type="button" key={text} disabled={Boolean(pending)} onClick={() => { changeDraft(text === 'Something stopped working' ? 'Please help fix ' : text === 'Help with an account' ? 'I need help with my account: ' : 'What is the status of my support request?'); inputRef.current?.focus() }}>{text}</button>
        )}</div>
      </div>}
      {snapshot?.nextBefore && <button type="button" className={styles.older} disabled={olderLoading} onClick={loadOlder}>{olderLoading ? 'Loading…' : 'Load earlier messages'}</button>}
      {messages.map(message => message.senderType === 'system'
        ? <div key={message.id} className={styles.systemMessage}><span>{message.body}</span><time dateTime={message.createdAt}>{dateLabel(message.createdAt)}</time></div>
        : <article key={message.id} className={`${styles.message} ${message.senderType === 'client' ? styles.customerMessage : styles.supportMessage}`}>
          <div className={styles.messageMeta}><strong>{senderLabel(message)}</strong><time dateTime={message.createdAt}>{dateLabel(message.createdAt)}</time></div>
          <div className={styles.messageBody}>{message.body}</div>
        </article>)}
      <div ref={endRef} />
    </div>
    {actions.some(action => ACTION_LABELS[action]) && <div className={styles.actions} aria-label="Conversation actions">
      {actions.filter(action => ACTION_LABELS[action]).map(action => <button type="button" key={action} onClick={() => act(action)} disabled={busy || Boolean(pendingAction)} className={action === 'still_broken' ? styles.reopen : ''}>{ACTION_LABELS[action]}</button>)}
    </div>}
    <form onSubmit={send} className={styles.composer}>
      {notice && <p className={styles.receipt} role="status">{notice}</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}
      {pendingAction && <div className={styles.pending}><span>Your previous action is awaiting confirmation.</span><button type="button" disabled={busy} onClick={() => act(pendingAction.payload.action, pendingAction)}>Retry saved action</button></div>}
      {pending && <p className={styles.pending}>This submission is saved on this browser until delivery is confirmed. Retry uses the same message ID.</p>}
      {devices.length > 0 && <label className={styles.deviceLabel}>Related device
        <select value={deviceId} disabled={busy || Boolean(pending)} onChange={event => { setDeviceId(event.target.value); changeDraft(draft, event.target.value) }}>
          <option value="">An account, cloud service, or not sure yet</option>
          {devices.map(device => <option key={device.id} value={device.id}>{device.name || device.hostname || 'Managed device'}{device.supportStatus ? ` · ${device.supportStatus.replaceAll('_', ' ')}` : ''}</option>)}
        </select>
      </label>}
      <div className={styles.inputRow}><label className={styles.inputLabel}><span className={styles.srOnly}>Message Atlas and Kocre support</span>
        <textarea ref={inputRef} value={draft} maxLength={4000} rows={2} disabled={busy || Boolean(pending) || !userId}
          onChange={event => changeDraft(event.target.value)} placeholder="Describe your issue or ask a question…"
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() } }} />
      </label><button className={styles.send} type="submit" disabled={busy || !userId || (!draft.trim() && !pending)}>{sending ? 'Saving…' : pending ? 'Retry safely' : 'Send'}</button></div>
      <p className={styles.sharing}>Shared with your organization and Kocre support. Keep passwords and sign-in codes out of chat.</p>
    </form>
  </section>
}
