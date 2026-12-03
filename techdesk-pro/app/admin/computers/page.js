'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { SERVICE_CATALOG } from '../../../lib/service-catalog.js'

const styles = {
  panel: { padding: 22, border: '1px solid var(--border)', borderRadius: 14, background: '#fff', marginBottom: 18 },
  input: { width: '100%', minWidth: 0, padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, font: 'inherit', background: '#fff' },
  button: { padding: '11px 16px', background: 'var(--teal)', color: '#fff', border: 0, borderRadius: 8, cursor: 'pointer', fontWeight: 600 },
  secondary: { padding: '10px 14px', background: '#fff', color: 'var(--ink)', border: '1px solid var(--border)', borderRadius: 8, cursor: 'pointer', fontWeight: 600 },
  muted: { color: 'var(--ink-muted)', fontSize: '.88rem', lineHeight: 1.7 },
  field: { display: 'grid', gap: 7, fontSize: '.9rem', marginBottom: 15 },
}
const PLATFORMS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
const RUNBOOKS = { health_diagnostics: 'Health checks', managed_file_restore: 'Approved configuration repair' }
const ELIGIBLE_ORDERS = new Set(['accepted', 'onboarding', 'active'])
function pendingKey(viewerId, organizationId) {
  if (!viewerId || !organizationId) throw new Error('The signed-in staff account could not be verified. Refresh before making a change.')
  return `kocre:computer-request:v1:admin:${viewerId}:${organizationId}`
}
function date(value) { return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-US') : 'Not recorded' }
function statusLabel(computer) {
  if (computer.status === 'revoked') return 'Disconnected'
  if (computer.status === 'requested') return 'Setup requested'
  if (computer.connection?.state === 'online') return 'Verified · connected'
  if (computer.connection?.state === 'offline') return 'Verified · offline'
  return 'Verified · connection unavailable'
}
function supportLabel(support) {
  if (support?.state === 'available') return 'Approved scope'
  if (support?.state === 'expired') return 'Authorization expired'
  if (support?.state === 'paused') return 'Service paused'
  if (support?.runbooks?.length) return 'Approved scope · connection not confirmed'
  return 'Support authorization unavailable'
}

export default function AdminComputersPage() {
  const [organizations, setOrganizations] = useState([])
  const [organizationId, setOrganizationId] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const [name, setName] = useState('')
  const [platform, setPlatform] = useState('win32')
  const [basis, setBasis] = useState('service_order')
  const [orderId, setOrderId] = useState('')
  const [scopeEvidence, setScopeEvidence] = useState('')
  const [existingDeviceId, setExistingDeviceId] = useState('')
  const [targets, setTargets] = useState({})
  const [attestations, setAttestations] = useState({})
  const [confirmDisconnect, setConfirmDisconnect] = useState(null)
  const sequence = useRef(0)
  const writing = useRef(false)
  const pending = useRef(null)
  const pendingScope = useRef(null)

  function restorePending(result) {
    const scope = { viewerId: result.viewerId, organizationId: result.organization?.id }
    const key = pendingKey(scope.viewerId, scope.organizationId)
    if (pendingScope.current && pendingScope.current.key !== key) {
      setName(''); setPlatform('win32'); setBasis('service_order'); setScopeEvidence(''); setExistingDeviceId('')
      setTargets({}); setAttestations({}); setConfirmDisconnect(null); setActionError(''); setNotice('')
    }
    const raw = window.sessionStorage.getItem(key)
    const saved = raw ? JSON.parse(raw) : null
    if (saved && (saved.version !== 1 || saved.viewerId !== scope.viewerId || saved.organizationId !== scope.organizationId || saved.request?.organizationId !== scope.organizationId || !['register', 'verify', 'disconnect'].includes(saved.request?.action))) {
      throw new Error('The saved computer request could not be restored. Review its outcome before creating a new request.')
    }
    pendingScope.current = { ...scope, key }
    pending.current = saved?.request || null
    setUncertain(Boolean(saved))
    if (saved) {
      setActionError('A previous computer request is waiting for confirmation.')
      if (saved.request.action === 'register') {
        setName(saved.request.name); setPlatform(saved.request.platform); setBasis(saved.request.basis)
        setScopeEvidence(saved.request.scopeEvidence || ''); setOrderId(saved.request.serviceOrderId || ''); setExistingDeviceId(saved.request.existingDeviceId || '')
      } else if (saved.request.action === 'verify') {
        setTargets((previous) => ({ ...previous, [saved.request.enrollmentId]: saved.request.pcDeviceId }))
        setAttestations((previous) => ({ ...previous, [saved.request.enrollmentId]: true }))
      } else setConfirmDisconnect(saved.request.enrollmentId)
    }
  }

  async function load(selectedId = '') {
    const current = ++sequence.current
    setLoading(true)
    try {
      const suffix = selectedId ? '?organizationId=' + encodeURIComponent(selectedId) : ''
      const response = await fetch('/api/computers/admin' + suffix, { cache: 'no-store', signal: AbortSignal.timeout(20000) })
      const result = await response.json().catch(() => null)
      if (current !== sequence.current) return
      if (!response.ok || !result || !Array.isArray(result.organizations)) throw new Error(result?.error || 'Unable to retrieve computer enrollment records.')
      setOrganizations(result.organizations)
      if (!result.organization && !selectedId && result.organizations.length) {
        const firstId = result.organizations[0].id
        setOrganizationId(firstId)
        await load(firstId)
        return
      }
      if (selectedId && result.organization?.id !== selectedId) throw new Error('The selected organization could not be verified. Reload its records.')
      setData(result.organization ? result : null)
      setOrganizationId(result.organization?.id || '')
      setLoadError('')
      const orders = (result.orders || []).filter((order) => ELIGIBLE_ORDERS.has(order.status))
      setOrderId((previous) => orders.some((order) => order.id === previous) ? previous : orders[0]?.id || '')
      if (result.organization) restorePending(result)
    } catch (error) {
      if (current === sequence.current) setLoadError(error.message || 'Unable to retrieve computer enrollment records.')
    } finally {
      if (current === sequence.current) setLoading(false)
    }
  }
  useEffect(() => {
    const selected = new URLSearchParams(window.location.search).get('organizationId') || ''
    load(selected)
    return () => { ++sequence.current }
  }, [])

  function switchOrganization(id) {
    if (busy || uncertain) return
    ++sequence.current
    setOrganizationId(id); setData(null); setNotice(''); setLoadError(''); setActionError('')
    setName(''); setPlatform('win32'); setBasis('service_order'); setOrderId(''); setScopeEvidence(''); setExistingDeviceId('')
    setTargets({}); setAttestations({}); setConfirmDisconnect(null)
    load(id)
  }

  async function submit(payload) {
    if (writing.current) return
    const request = pending.current || payload
    if (!request) return
    const scope = pendingScope.current
    if (!scope || scope.viewerId !== data?.viewerId || scope.organizationId !== request.organizationId) {
      setActionError('Refresh this page to verify the staff account and organization before making a change.')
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
      const { organizationId: requestedOrganization, ...actionPayload } = request
      const response = await fetch('/api/computers/admin', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request.action === 'register' ? request : actionPayload),
        signal: AbortSignal.timeout(60000),
      })
      const result = await response.json().catch(() => null)
      definitiveRefusal = [400, 403, 404, 409, 422].includes(response.status) && Boolean(result?.error) && result?.code !== 'computer_inventory_limit'
      if (!response.ok || !result?.success || !result.computer?.id) throw new Error(result?.error || 'The change could not be confirmed.')
      window.sessionStorage.removeItem(scope.key)
      pending.current = null
      setUncertain(false)
      setConfirmDisconnect(null)
      if (request.action === 'register') {
        setName(''); setScopeEvidence(''); setExistingDeviceId('')
        setNotice('Setup request saved. Verify the exact connected computer when assisted setup is complete.')
      } else if (request.action === 'verify') {
        setTargets((previous) => ({ ...previous, [request.enrollmentId]: '' }))
        setAttestations((previous) => ({ ...previous, [request.enrollmentId]: false }))
        setNotice('Computer identity and connection verified. Approved support scope is shown separately below.')
      } else setNotice('Enrollment disconnected. Future Kocre work is blocked; an action already started may still finish.')
      await load(requestedOrganization)
    } catch (error) {
      if (definitiveRefusal) {
        try {
          window.sessionStorage.removeItem(scope.key)
          pending.current = null
          setUncertain(false)
        } catch { setUncertain(true) }
      } else setUncertain(true)
      setActionError(error.message || 'The change could not be confirmed.')
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  function register(event) {
    event.preventDefault()
    if (busy || uncertain || loading || loadError || !organizationId) return
    submit({
      action: 'register', requestId: crypto.randomUUID(), organizationId,
      name: name.trim(), platform, basis,
      ...(basis === 'operator' ? { scopeEvidence: scopeEvidence.trim() } : {}),
      ...(basis === 'service_order' ? { serviceOrderId: orderId } : {}),
      ...(existingDeviceId ? { existingDeviceId } : {}),
    })
  }

  const computers = data?.computers || []
  const orders = (data?.orders || []).filter((order) => ELIGIBLE_ORDERS.has(order.status))
  const connectedDevices = data?.connectedDevices || []
  const disabled = busy || uncertain || loading || Boolean(loadError)

  return <div style={{ maxWidth: 1100 }}>
    <header className="admin-page-header" style={{ marginBottom: 20 }}>
      <div>
        <h1 className="admin-page-title">Computer enrollment</h1>
        <p className="admin-page-desc">Coordinate setup, verify the exact customer computer, and review its approved support scope.</p>
      </div>
    </header>

    <section style={styles.panel}>
      <div style={{ display: 'flex', gap: 14, alignItems: 'end', flexWrap: 'wrap' }}>
        <div style={{ ...styles.field, flex: '1 1 300px', marginBottom: 0 }}>
          <label htmlFor="computer-organization">Customer organization</label>
          <select id="computer-organization" value={organizationId} disabled={busy || uncertain || loading} onChange={(event) => switchOrganization(event.target.value)} style={styles.input}>
            {!organizations.length && <option value="">{loading ? 'Loading organizations…' : 'No organizations available'}</option>}
            {organizations.map((organization) => <option key={organization.id} value={organization.id}>{organization.name}</option>)}
          </select>
        </div>
        <button type="button" style={styles.secondary} disabled={busy || loading} onClick={() => load(organizationId)}>{loading ? 'Checking…' : 'Refresh status'}</button>
      </div>
      {organizationId && <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', marginTop: 15, fontSize: '.9rem' }}>
        <Link href={'/admin/activation?organizationId=' + encodeURIComponent(organizationId)} style={{ color: 'var(--teal)' }}>Review activation →</Link>
        <Link href={'/admin/onboarding?organizationId=' + encodeURIComponent(organizationId)} style={{ color: 'var(--teal)' }}>Review onboarding →</Link>
      </div>}
    </section>

    {loading && !data && <p role="status">Loading enrollment records…</p>}
    {loadError && <div role="alert" style={{ ...styles.panel, background: '#fff6f5', color: '#b42318' }}>
      {loadError} {data && 'The records below may be out of date.'}{' '}
      <button type="button" disabled={busy || loading} onClick={() => load(organizationId)} style={styles.secondary}>Retry loading</button>
    </div>}
    {actionError && <div role="alert" style={{ ...styles.panel, background: '#fff6f5', color: '#b42318' }}>
      <p style={{ margin: 0 }}>{actionError}</p>
      {uncertain && <>
        <p style={{ ...styles.muted, margin: '8px 0 12px' }}>The response was interrupted. Retry the same saved request before changing the organization, computer or setup details.</p>
        {pending.current?.action === 'register' && <p style={{ ...styles.muted, margin: '0 0 12px' }}>Saved setup request: <strong>{pending.current.name}</strong> · {PLATFORMS[pending.current.platform] || 'Computer'}</p>}
        <button type="button" style={styles.secondary} disabled={busy} onClick={() => submit()}>{busy ? 'Checking request…' : 'Retry same request'}</button>
      </>}
    </div>}
    {notice && <div role="status" style={{ ...styles.panel, background: '#ecfdf3', color: '#067647' }}>{notice}</div>}
    {data?.connectionError && <div role="status" style={{ ...styles.panel, background: '#fff4e6' }}>
      <strong>Endpoint connection could not be checked</strong>
      <p style={{ ...styles.muted, margin: '6px 0 0' }}>Saved enrollment records are available. Refresh the connection before verifying a computer; an unavailable connection is not proof that a computer is offline.</p>
    </div>}
    {!loading && !loadError && !organizations.length && <div style={styles.panel}>
      <h2 style={{ marginTop: 0, fontSize: '1.2rem' }}>No customer organizations yet</h2>
      <p style={styles.muted}>A computer must belong to a customer organization before setup can be recorded.</p>
      <Link href="/admin/clients" style={{ color: 'var(--teal)', fontWeight: 600 }}>Open clients →</Link>
    </div>}

    {data && <>
      <section aria-labelledby="enrolled-computers-title" style={{ marginBottom: 24 }}>
        <h2 id="enrolled-computers-title" style={{ fontSize: '1.1rem', margin: '0 0 14px' }}>{data.organization.name} · {computers.length} {computers.length === 1 ? 'computer' : 'computers'}</h2>
        {!computers.length && <div style={styles.panel}>
          <h3 style={{ margin: '0 0 8px', fontSize: '1.1rem' }}>No computers registered</h3>
          <p style={{ ...styles.muted, margin: 0 }}>Register a computer under an accepted service order, or record an explicit internal test scope below.</p>
        </div>}
        {computers.map((computer) => {
          const choices = connectedDevices.filter((device) => device.platform === computer.platform && device.status === 'online')
          const target = targets[computer.id] || ''
          const eligibleTarget = choices.some((device) => device.id === target)
          return <article key={computer.id} style={styles.panel}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', alignItems: 'start' }}>
              <div style={{ minWidth: 0 }}>
                <h3 style={{ margin: '0 0 6px', fontSize: '1.15rem', overflowWrap: 'anywhere' }}>{computer.name}</h3>
                <p style={{ ...styles.muted, margin: 0 }}>{PLATFORMS[computer.platform] || 'Computer'} · {computer.basis === 'operator' ? 'Internal operator scope' : 'Service order'}</p>
              </div>
              <span className="ticket-platform" style={{ background: computer.connection?.state === 'online' && computer.status === 'verified' ? '#ecfdf3' : '#f2f4f7', color: computer.connection?.state === 'online' && computer.status === 'verified' ? '#067647' : '#475467' }}>{statusLabel(computer)}</span>
            </div>
            <dl style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, margin: '18px 0', fontSize: '.85rem' }}>
              <div><dt style={styles.muted}>Setup requested</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.createdAt)}</dd></div>
              <div><dt style={styles.muted}>Verified</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.verifiedAt)}</dd></div>
              {computer.status === 'verified' && <>
                <div><dt style={styles.muted}>Last seen</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.connection?.lastSeenAt)}</dd></div>
                <div><dt style={styles.muted}>Connection checked</dt><dd style={{ margin: '3px 0 0' }}>{date(computer.connection?.checkedAt)}</dd></div>
              </>}
            </dl>
            <div style={{ background: '#f8fafb', padding: '12px 14px', borderRadius: 8 }}>
              <strong style={{ fontSize: '.9rem' }}>{computer.status === 'revoked' ? 'Enrollment disconnected' : supportLabel(computer.support)}</strong>
              {computer.status !== 'revoked' && computer.support?.runbooks?.length > 0 && <p style={{ ...styles.muted, margin: '4px 0 0' }}>{computer.support.runbooks.map((runbook) => RUNBOOKS[runbook] || 'Approved support task').join(' · ')}</p>}
              {computer.status !== 'revoked' && computer.support?.expiresAt && <p style={{ ...styles.muted, margin: '4px 0 0' }}>Scope expires: {date(computer.support.expiresAt)}</p>}
            </div>

            {computer.status === 'requested' && <div style={{ marginTop: 18 }}>
              <h4 style={{ fontSize: '1rem', margin: '0 0 8px' }}>Verify connected computer</h4>
              <p style={{ ...styles.muted, margin: '0 0 12px' }}>Complete assisted setup first, then select the exact computer belonging to this organization. Verification records its identity and connection; support permissions are reviewed separately.</p>
              {choices.length ? <>
                <div style={styles.field}>
                  <label htmlFor={'pc-target-' + computer.id}>Connected {PLATFORMS[computer.platform] || ''} computer</label>
                  <select id={'pc-target-' + computer.id} value={target} disabled={disabled} onChange={(event) => {
                    setTargets((previous) => ({ ...previous, [computer.id]: event.target.value }))
                    setAttestations((previous) => ({ ...previous, [computer.id]: false }))
                  }} style={styles.input}>
                    <option value="">Select the exact computer</option>
                    {choices.map((device) => <option key={device.id} value={device.id}>{device.label || device.hostname || 'Connected computer'}{device.hostname && device.hostname !== device.label ? ' — ' + device.hostname : ''} · {device.id}</option>)}
                  </select>
                </div>
                <label style={{ display: 'flex', gap: 9, alignItems: 'start', ...styles.muted, marginBottom: 14 }}>
                  <input type="checkbox" checked={attestations[computer.id] || false} disabled={disabled || !eligibleTarget} onChange={(event) => setAttestations((previous) => ({ ...previous, [computer.id]: event.target.checked }))} style={{ marginTop: 5 }} />
                  I checked that the selected computer is the one requested by {data.organization.name}.
                </label>
                <button type="button" style={styles.button} disabled={disabled || !eligibleTarget || !attestations[computer.id]} onClick={() => submit({ action: 'verify', organizationId, enrollmentId: computer.id, pcDeviceId: target })}>{busy ? 'Saving…' : 'Verify this computer'}</button>
              </> : <p style={{ ...styles.muted, margin: 0 }}>No online {PLATFORMS[computer.platform] || ''} computer is available in the authorized connection. Complete the approved endpoint setup, then refresh this page.</p>}
            </div>}

            {computer.canDisconnect && computer.status !== 'revoked' && <div style={{ marginTop: 18 }}>
              {confirmDisconnect !== computer.id ? <button type="button" style={styles.secondary} disabled={disabled} onClick={() => setConfirmDisconnect(computer.id)}>{computer.status === 'requested' ? 'Cancel setup' : 'Disconnect enrollment'}</button> : <div style={{ borderTop: '1px solid var(--border)', paddingTop: 16 }}>
                <p style={{ ...styles.muted, margin: '0 0 12px' }}>{computer.status === 'requested' ? 'Cancel this setup request?' : 'Disconnect this enrollment? This blocks future Kocre work. An action that has already started may still finish.'}</p>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button type="button" style={{ ...styles.secondary, color: '#b42318' }} disabled={disabled} onClick={() => submit({ action: 'disconnect', organizationId, enrollmentId: computer.id })}>{busy ? 'Saving…' : 'Confirm disconnect'}</button>
                  <button type="button" style={styles.secondary} disabled={busy || uncertain} onClick={() => setConfirmDisconnect(null)}>Keep enrollment</button>
                </div>
              </div>}
            </div>}
          </article>
        })}
      </section>

      <section style={styles.panel} aria-labelledby="register-computer-title">
        <h2 id="register-computer-title" style={{ fontSize: '1.2rem', margin: '0 0 8px' }}>Register a computer for setup</h2>
        <p style={{ ...styles.muted, margin: '0 0 18px' }}>Setup is assisted. Record the customer’s request and scope, then verify the installed endpoint above.</p>
        {!data.canRegister ? <p role="status" style={{ ...styles.muted, margin: 0 }}>{data.registrationReason || 'New computer setup is unavailable for this organization.'}</p> : <form onSubmit={register}>
          <fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', columnGap: 16 }}>
              <div style={styles.field}>
                <label htmlFor="staff-computer-name">Computer name</label>
                <input id="staff-computer-name" required minLength={2} maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="For example, Reception laptop" autoComplete="off" style={styles.input} />
              </div>
              <div style={styles.field}>
                <label htmlFor="staff-computer-platform">Operating system</label>
                <select id="staff-computer-platform" value={platform} onChange={(event) => setPlatform(event.target.value)} style={styles.input}>
                  {Object.entries(PLATFORMS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </div>
            </div>
            <div style={styles.field}>
              <label htmlFor="computer-enrollment-basis">Enrollment basis</label>
              <select id="computer-enrollment-basis" value={basis} onChange={(event) => setBasis(event.target.value)} style={styles.input}>
                <option value="service_order">Accepted service order</option>
                <option value="operator">Internal operator test</option>
              </select>
            </div>
            {basis === 'service_order' ? <div style={styles.field}>
              <label htmlFor="computer-service-order">Service order</label>
              <select id="computer-service-order" required value={orderId} onChange={(event) => setOrderId(event.target.value)} style={styles.input}>
                {!orders.length && <option value="">No accepted, onboarding or active order</option>}
                {orders.map((order) => <option key={order.id} value={order.id}>{SERVICE_CATALOG[order.serviceKey]?.name || 'Agreed support service'} — {order.status} · {order.id}</option>)}
              </select>
            </div> : <p style={{ ...styles.muted, margin: '0 0 15px' }}>Internal tests keep the organization’s commercial activation status unchanged. Record the owner-approved test and intended computer in the evidence below.</p>}
            {basis === 'operator' && <div style={styles.field}>
              <label htmlFor="computer-test-evidence">Internal test evidence</label>
              <textarea id="computer-test-evidence" required minLength={12} maxLength={2000} rows={3} value={scopeEvidence} onChange={(event) => setScopeEvidence(event.target.value)} placeholder="Reference the approved setup request or describe the authorized internal test." style={styles.input} />
            </div>}
            {(data.legacyDevices || []).length > 0 && <div style={styles.field}>
              <label htmlFor="existing-computer-record">Existing customer computer record</label>
              <select id="existing-computer-record" value={existingDeviceId} onChange={(event) => {
                setExistingDeviceId(event.target.value)
                const device = data.legacyDevices.find((entry) => entry.id === event.target.value)
                if (device) setName(device.name || '')
              }} style={styles.input}>
                <option value="">Create a new computer record</option>
                {data.legacyDevices.map((device) => <option key={device.id} value={device.id}>{device.name} · {device.id}</option>)}
              </select>
            </div>}
            <button type="submit" style={styles.button} disabled={disabled || name.trim().length < 2 || basis === 'operator' && scopeEvidence.trim().length < 12 || basis === 'service_order' && !orderId}>{busy ? 'Saving…' : 'Register setup request'}</button>
          </fieldset>
        </form>}
      </section>
    </>}
  </div>
}
