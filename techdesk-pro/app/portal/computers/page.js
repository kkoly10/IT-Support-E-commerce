'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { SERVICE_CATALOG } from '../../../lib/service-catalog.js'
import { saveComputerSetupDownload } from '../../../lib/computer-setup-download.mjs'

const styles = {
  panel: { background: '#fff', border: '1px solid var(--border)', borderRadius: 14, padding: 22 },
  muted: { color: 'var(--ink-muted)', fontSize: '.9rem', lineHeight: 1.7 },
  input: { width: '100%', minWidth: 0, padding: '11px 12px', border: '1px solid var(--border)', borderRadius: 8, font: 'inherit', background: '#fff' },
  button: { padding: '11px 17px', background: 'var(--teal)', color: '#fff', border: 0, borderRadius: 8, fontWeight: 600, cursor: 'pointer' },
  secondary: { padding: '10px 14px', background: '#fff', color: 'var(--ink)', border: '1px solid var(--border)', borderRadius: 8, fontWeight: 600, cursor: 'pointer' },
  field: { display: 'grid', gap: 7, fontSize: '.9rem' },
}
const PLATFORMS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
const RUNBOOKS = { health_diagnostics: 'Health checks', managed_file_restore: 'Approved configuration repair' }
const ELIGIBLE_ORDERS = new Set(['accepted', 'onboarding', 'active'])
function pendingKey(viewerId, organizationId) {
  if (!viewerId || !organizationId) throw new Error('Your signed-in account could not be verified. Refresh this page before making a change.')
  return `kocre:computer-request:v1:client:${viewerId}:${organizationId}`
}
function date(value) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-US') : 'Not yet recorded'
}
function statusFor(computer) {
  if (computer.setup?.phase === 'disconnecting') return { label: 'Access blocked', color: '#b54708', background: '#fff4e6' }
  if (computer.status === 'revoked') return { label: 'Disconnected', color: '#475467', background: '#f2f4f7' }
  if (computer.setup?.phase === 'expired') return { label: 'Setup file expired', color: '#b54708', background: '#fff4e6' }
  if (computer.setup?.phase === 'invited') return { label: 'Ready to install', color: '#1d4ed8', background: '#eef4ff' }
  if (computer.setup?.phase === 'consumed') return { label: 'Verifying computer', color: '#1d4ed8', background: '#eef4ff' }
  if (computer.status === 'requested') return { label: 'Setup requested', color: '#1d4ed8', background: '#eef4ff' }
  if (computer.connection?.state === 'online') return { label: 'Connected', color: '#067647', background: '#ecfdf3' }
  if (computer.connection?.state === 'offline') return { label: 'Offline', color: '#b54708', background: '#fff4e6' }
  return { label: 'Status unavailable', color: '#475467', background: '#f2f4f7' }
}
function supportLabel(computer) {
  if (computer.setup?.phase === 'disconnecting') return 'Kocre work is blocked; disconnection is being confirmed'
  if (computer.status === 'revoked') return 'Kocre access disconnected'
  if (computer.status === 'requested') return 'Setup must be completed before computer support is available'
  if (computer.support?.state === 'available') return 'Approved computer support tasks'
  if (computer.support?.state === 'expired') return 'Support authorization needs renewal'
  if (computer.support?.state === 'paused') return 'Computer support is paused'
  if (computer.support?.runbooks?.length) return 'Approved tasks await a confirmed connection'
  return 'Kocre is reviewing support readiness'
}

export default function ComputersPage() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [name, setName] = useState('')
  const [platform, setPlatform] = useState('win32')
  const [orderId, setOrderId] = useState('')
  const [confirmDisconnect, setConfirmDisconnect] = useState(null)
  const [uncertain, setUncertain] = useState(false)
  const sequence = useRef(0)
  const writing = useRef(false)
  const pending = useRef(null)
  const pendingScope = useRef(null)

  function restorePending(result) {
    const scope = { viewerId: result.viewerId, organizationId: result.organization?.id }
    const key = pendingKey(scope.viewerId, scope.organizationId)
    if (pendingScope.current && pendingScope.current.key !== key) {
      setName(''); setPlatform('win32'); setConfirmDisconnect(null); setActionError(''); setNotice('')
    }
    const raw = window.sessionStorage.getItem(key)
    const saved = raw ? JSON.parse(raw) : null
    if (saved && (saved.version !== 1 || saved.viewerId !== scope.viewerId || saved.organizationId !== scope.organizationId || !['register', 'disconnect', 'prepare_setup', 'download_setup', 'reconcile_setup'].includes(saved.request?.action))) {
      throw new Error('The saved computer request could not be restored. Contact Kocre before submitting it again.')
    }
    pendingScope.current = { ...scope, key }
    pending.current = saved?.request || null
    setUncertain(Boolean(saved))
    if (saved) {
      setActionError('A previous computer request is waiting for confirmation.')
      if (saved.request.action === 'register') {
        setName(saved.request.name); setPlatform(saved.request.platform); setOrderId(saved.request.serviceOrderId)
      } else if (saved.request.action === 'disconnect') setConfirmDisconnect(saved.request.enrollmentId)
    }
  }

  async function load() {
    const current = ++sequence.current
    setLoading(true)
    try {
      const response = await fetch('/api/computers', { cache: 'no-store', signal: AbortSignal.timeout(20000) })
      const result = await response.json().catch(() => null)
      if (current !== sequence.current) return
      if (!response.ok || !result || !Array.isArray(result.computers)) throw new Error(result?.error || 'Unable to load your computers. Please retry.')
      setData(result)
      setLoadError('')
      const orders = (result.orders || []).filter((order) => ELIGIBLE_ORDERS.has(order.status))
      setOrderId((previous) => orders.some((order) => order.id === previous) ? previous : orders[0]?.id || '')
      restorePending(result)
    } catch (error) {
      if (current === sequence.current) setLoadError(error.message || 'Unable to load your computers. Please retry.')
    } finally {
      if (current === sequence.current) setLoading(false)
    }
  }
  useEffect(() => {
    load()
    return () => { ++sequence.current }
  }, [])

  async function submit(payload) {
    if (writing.current) return
    const request = pending.current || payload
    if (!request) return
    // Keep the original request and identifier until its outcome is known.
    // A timeout must not turn a retry into a second registration.
    const scope = pendingScope.current
    if (!scope || scope.viewerId !== data?.viewerId || scope.organizationId !== data?.organization?.id) {
      setActionError('Refresh this page to verify your signed-in account before making a change.')
      return
    }
    try {
      window.sessionStorage.setItem(scope.key, JSON.stringify({ version: 1, viewerId: scope.viewerId, organizationId: scope.organizationId, request }))
    } catch {
      setActionError('This browser could not save the request for a safe retry. Allow session data for this site, then retry. Nothing was sent.')
      return
    }
    pending.current = request
    writing.current = true
    setBusy(true); setActionError(''); setNotice('')
    let definitiveRefusal = false
    try {
      const response = await fetch('/api/computers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
        signal: AbortSignal.timeout(60000),
      })
      const result = await response.json().catch(() => null)
      definitiveRefusal = [400, 403, 404, 409, 422].includes(response.status) && Boolean(result?.error) && result?.code !== 'computer_inventory_limit'
      if (!response.ok || !result?.success || !result.computer?.id) throw new Error(result?.error || 'We could not confirm that your change was saved.')
      if (['prepare_setup', 'download_setup'].includes(request.action) && result.installation) {
        const selected = data.computers.find(computer => computer.id === request.enrollmentId)
        saveComputerSetupDownload(result.installation, { organizationId: scope.organizationId, enrollmentId: request.enrollmentId, platform: selected?.platform })
      }
      if (['prepare_setup', 'download_setup'].includes(request.action) && !result.installation && !['consumed', 'verified', 'expired', 'revoked', 'disconnecting'].includes(result.computer.setup?.phase)) throw new Error('The connection file could not be confirmed. Retry this same request.')
      window.sessionStorage.removeItem(scope.key)
      pending.current = null
      setUncertain(false)
      setConfirmDisconnect(null)
      if (request.action === 'register') {
        setName('')
        setNotice(result.computer.setup?.mode === 'automatic' ? 'Setup requested. Prepare this computer’s connection file below to continue installation.' : 'Setup requested. Kocre will coordinate installation and verify this computer before marking it connected.')
      } else if (['prepare_setup', 'download_setup'].includes(request.action)) {
        setNotice(result.installation ? 'Your connection file is ready. Use it when Kocre Support asks for a connection file, then check the installation below.' : 'This setup request has progressed. Its current installation status is shown below.')
      } else if (request.action === 'reconcile_setup') {
        setNotice(result.computer.setup?.phase === 'disconnecting' ? 'Kocre work remains blocked. Disconnection confirmation is still pending.' : result.computer.status === 'verified' ? 'The computer’s installation is verified. Its connection and support status are shown below.' : result.computer.status === 'revoked' ? 'Disconnection confirmed.' : 'Setup status checked. Follow the next step shown for this computer.')
      } else setNotice(result.computer.setup?.phase === 'disconnecting' ? 'Kocre work is blocked. We are confirming the disconnection.' : 'This computer’s Kocre enrollment has been disconnected.')
      await load()
    } catch (error) {
      if (definitiveRefusal) {
        try {
          window.sessionStorage.removeItem(scope.key)
          pending.current = null
          setUncertain(false)
        } catch { setUncertain(true) }
      } else setUncertain(true)
      setActionError(error.message || 'We could not confirm that your change was saved.')
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  function register(event) {
    event.preventDefault()
    if (busy || uncertain || loading || loadError || !data?.canRegister || !orderId) return
    submit({ action: 'register', requestId: crypto.randomUUID(), name: name.trim(), platform, serviceOrderId: orderId })
  }

  const computers = data?.computers || []
  const orders = (data?.orders || []).filter((order) => ELIGIBLE_ORDERS.has(order.status))
  const disabled = busy || uncertain || loading || Boolean(loadError)

  return <div style={{ maxWidth: 1050 }}>
    <header className="portal-page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: 18, flexWrap: 'wrap', marginBottom: 24 }}>
      <div>
        <h1 style={{ fontSize: '1.65rem', marginBottom: 6 }}>Your computers</h1>
        <p style={{ ...styles.muted, margin: 0 }}>Add a computer for setup, check its connection, and request support for the right device.</p>
      </div>
      <button type="button" style={styles.secondary} disabled={busy || loading} onClick={load}>{loading ? 'Checking…' : 'Refresh status'}</button>
    </header>

    {loading && !data && <p role="status" className="portal-page-loading">Loading your computers…</p>}
    {loadError && <div role="alert" style={{ ...styles.panel, background: '#fff6f5', color: '#b42318', marginBottom: 18 }}>
      {loadError} {data && 'The list below may be out of date.'}{' '}
      <button type="button" style={styles.secondary} disabled={busy || loading} onClick={load}>Retry loading</button>
    </div>}
    {actionError && <div role="alert" style={{ ...styles.panel, background: '#fff6f5', color: '#b42318', marginBottom: 18 }}>
      <p style={{ margin: 0 }}>{actionError}</p>
      {uncertain && <>
        <p style={{ ...styles.muted, margin: '8px 0 12px' }}>The response was interrupted. Retry this same request to confirm its result before making another change.</p>
        {pending.current?.action === 'register' && <p style={{ ...styles.muted, margin: '0 0 12px' }}>Saved setup request: <strong>{pending.current.name}</strong> · {PLATFORMS[pending.current.platform] || 'Computer'}</p>}
        <button type="button" style={styles.secondary} disabled={busy} onClick={() => submit()}>{busy ? 'Checking request…' : 'Retry same request'}</button>
      </>}
    </div>}
    {notice && <div role="status" style={{ ...styles.panel, color: '#067647', background: '#ecfdf3', marginBottom: 18 }}>{notice}</div>}

    {data && <>
      <section aria-labelledby="computer-list-title" style={{ marginBottom: 24 }}>
        <h2 id="computer-list-title" style={{ fontSize: '1.1rem', margin: '0 0 14px' }}>{data.organization?.name || 'Your organization'} · {computers.length} {computers.length === 1 ? 'computer' : 'computers'}</h2>
        {!computers.length ? <div style={{ ...styles.panel, padding: 28 }}>
          <h3 style={{ margin: '0 0 8px', fontSize: '1.15rem' }}>Your computers will appear here</h3>
          <p style={{ ...styles.muted, margin: 0 }}>Once a computer is added, you can follow its setup and connection status here. Kocre verifies the connection before it is ready for approved computer support.</p>
        </div> : <div style={{ display: 'grid', gap: 16 }}>
          {computers.map((computer) => {
            const status = statusFor(computer)
            return <article key={computer.id} style={styles.panel}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: 16, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0 }}>
                  <h3 style={{ margin: '0 0 5px', fontSize: '1.15rem', overflowWrap: 'anywhere' }}>{computer.name}</h3>
                  <p style={{ ...styles.muted, margin: 0 }}>{PLATFORMS[computer.platform] || 'Computer'}{computer.support?.internalTest || computer.basis === 'operator' ? ' · Internal test' : ''}</p>
                </div>
                <span style={{ fontSize: '.8rem', fontWeight: 600, padding: '6px 10px', borderRadius: 99, color: status.color, background: status.background }}>{status.label}</span>
              </div>
              <p style={{ margin: '17px 0 4px', fontSize: '.94rem', fontWeight: 600 }}>{supportLabel(computer)}</p>
              {computer.status === 'requested' && computer.setup?.mode !== 'automatic' && <p style={{ ...styles.muted, margin: '4px 0' }}>Kocre will coordinate assisted installation and confirm that this is the correct computer.</p>}
              {computer.setup?.mode === 'automatic' && computer.status === 'requested' && <div style={{ marginTop: 16, padding: 16, borderRadius: 9, background: '#f8fafb' }}>
                <h4 style={{ margin: '0 0 6px', fontSize: '1rem' }}>Install Kocre Support</h4>
                <p style={{ ...styles.muted, margin: 0 }}>{computer.setup.phase === 'expired'
                  ? 'This connection file has expired. Cancel this setup request and add the computer again to prepare a new file.'
                  : computer.setup.phase === 'consumed'
                    ? 'The installation has registered. Check its status to finish verifying this computer.'
                    : 'Prepare a connection file for this computer, then use it when Kocre Support asks for the file. Keep the file private; it connects the installation to your organization.'}</p>
                {(computer.setup.message || computer.setup.runtime?.message) && <p style={{ ...styles.muted, margin: '8px 0 0' }}>{computer.setup.message || computer.setup.runtime.message}</p>}
                {computer.setup.expiresAt && <p style={{ ...styles.muted, margin: '8px 0 0' }}>Connection file expires: {date(computer.setup.expiresAt)}</p>}
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
                  {computer.setup.canDownload ? <button type="button" style={styles.button} disabled={disabled} onClick={() => submit({ action: 'download_setup', enrollmentId: computer.id })}>{busy ? 'Preparing…' : 'Download connection file again'}</button> : computer.setup.canPrepare && <button type="button" style={styles.button} disabled={disabled} onClick={() => submit({ action: 'prepare_setup', requestId: computer.setup.requestId || crypto.randomUUID(), enrollmentId: computer.id })}>{busy ? 'Preparing…' : 'Prepare connection file'}</button>}
                  {computer.setup.canReconcile && <button type="button" style={styles.secondary} disabled={disabled} onClick={() => submit({ action: 'reconcile_setup', enrollmentId: computer.id })}>{busy ? 'Checking…' : 'Check installation'}</button>}
                </div>
              </div>}
              {computer.status === 'verified' && computer.connection?.state === 'offline' && <p style={{ ...styles.muted, margin: '4px 0' }}>Check that this computer is awake and connected to the internet, then refresh its status.</p>}
              {computer.status === 'verified' && computer.connection?.state === 'unavailable' && <p style={{ ...styles.muted, margin: '4px 0' }}>We cannot check the connection right now. You can still send Kocre a support request.</p>}
              {computer.status === 'verified' && computer.support?.state === 'available' && computer.support.runbooks?.length > 0 && <p style={{ ...styles.muted, margin: '4px 0' }}>{computer.support.runbooks.map((runbook) => RUNBOOKS[runbook] || 'Approved support task').join(' · ')}</p>}
              <dl style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, margin: '16px 0 0', fontSize: '.84rem' }}>
                <div><dt style={styles.muted}>Added</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.createdAt)}</dd></div>
                {computer.status === 'verified' && <>
                  <div><dt style={styles.muted}>Last seen</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.connection?.lastSeenAt)}</dd></div>
                  <div><dt style={styles.muted}>Connection checked</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.connection?.checkedAt)}</dd></div>
                </>}
              </dl>
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginTop: 18 }}>
                {computer.setup?.canReconcile && computer.status !== 'requested' && <button type="button" style={styles.secondary} disabled={disabled} onClick={() => submit({ action: 'reconcile_setup', enrollmentId: computer.id })}>{busy ? 'Checking…' : computer.setup.phase === 'disconnecting' ? 'Confirm disconnection' : 'Check setup status'}</button>}
                {computer.status === 'verified' && computer.deviceId && <Link href={'/portal/tickets/new?deviceId=' + encodeURIComponent(computer.deviceId)} style={{ color: 'var(--teal)', fontWeight: 600 }}>Request support →</Link>}
                {computer.canDisconnect && computer.status !== 'revoked' && confirmDisconnect !== computer.id && <button type="button" style={{ ...styles.secondary, fontSize: '.84rem' }} disabled={disabled} onClick={() => setConfirmDisconnect(computer.id)}>{computer.status === 'requested' ? 'Cancel setup' : 'Disconnect computer'}</button>}
              </div>
              {confirmDisconnect === computer.id && <div style={{ marginTop: 16, borderTop: '1px solid var(--border)', paddingTop: 16 }}>
                <p style={{ margin: '0 0 12px', ...styles.muted }}>{computer.status === 'requested' ? 'Cancel this setup request?' : 'Disconnect this computer from Kocre support? This blocks future Kocre work. An action that has already started may still finish.'}</p>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button type="button" style={{ ...styles.secondary, color: '#b42318' }} disabled={disabled} onClick={() => submit({ action: 'disconnect', enrollmentId: computer.id })}>{busy ? 'Saving…' : computer.status === 'requested' ? 'Confirm cancellation' : 'Confirm disconnect'}</button>
                  <button type="button" style={styles.secondary} disabled={busy || uncertain} onClick={() => setConfirmDisconnect(null)}>Keep computer</button>
                </div>
              </div>}
            </article>
          })}
        </div>}
      </section>

      <section aria-labelledby="add-computer-title" style={{ ...styles.panel, marginBottom: 18 }}>
        <h2 id="add-computer-title" style={{ fontSize: '1.2rem', margin: '0 0 8px' }}>Add a computer</h2>
        <p style={{ ...styles.muted, margin: '0 0 18px' }}>{data.setup?.message || 'Setup is assisted by Kocre. Add your computer’s name and operating system, and Kocre will coordinate installation and verification.'}</p>
        {data.canRegister && orders.length ? <form onSubmit={register}>
          <fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 16, marginBottom: 16 }}>
              <div style={styles.field}>
                <label htmlFor="computer-name">Computer name</label>
                <input id="computer-name" required minLength={2} maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="For example, Office laptop" autoComplete="off" style={styles.input} />
              </div>
              <div style={styles.field}>
                <label htmlFor="computer-platform">Operating system</label>
                <select id="computer-platform" value={platform} onChange={(event) => setPlatform(event.target.value)} style={styles.input}>
                  {Object.entries(PLATFORMS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </div>
            </div>
            <div style={{ ...styles.field, marginBottom: 18 }}>
              <label htmlFor="computer-service-order">Service for this computer</label>
              <select id="computer-service-order" required value={orderId} onChange={(event) => setOrderId(event.target.value)} style={styles.input}>
                {orders.map((order) => <option key={order.id} value={order.id}>{SERVICE_CATALOG[order.serviceKey]?.name || 'Agreed support service'} — {order.status === 'active' ? 'Active' : 'Setup in progress'}</option>)}
              </select>
            </div>
            <button type="submit" style={styles.button} disabled={disabled || name.trim().length < 2 || !orderId}>{busy ? 'Saving…' : 'Request computer setup'}</button>
          </fieldset>
        </form> : <div style={{ borderRadius: 9, padding: 15, background: '#f8fafb' }}>
          <p style={{ ...styles.muted, margin: '0 0 10px' }}>{data.registrationReason || 'Computer setup becomes available after your service has been accepted.'}</p>
          <Link href="/portal/activation" style={{ color: 'var(--teal)', fontWeight: 600 }}>Review offer &amp; activation →</Link>
        </div>}
      </section>
    </>}
  </div>
}
