'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { checksFor, formatOrderAmount, ORDER_STATUS_LABELS } from '../../../lib/client-activation.js'
import { SERVICE_CATALOG } from '../../../lib/service-catalog.js'
import { activationFetch, activationStorageKey, clearPendingActivation, hasActivationReceipt, isDefinitiveActivationFailure, readPendingActivation, savePendingActivation } from '../../../lib/activation-request-client.mjs'

const panel = { background: '#fff', border: '1px solid var(--border)', borderRadius: 14, padding: 22, marginBottom: 18, minWidth: 0 }
const muted = { color: 'var(--ink-muted)', fontSize: '.9rem', lineHeight: 1.7 }
const actionStyle = { padding: '11px 17px', minHeight: 44, background: 'var(--teal)', border: 0, borderRadius: 8, color: '#fff', cursor: 'pointer', fontWeight: 600 }
const secondary = { ...actionStyle, border: '1px solid var(--border)', background: '#fff', color: 'var(--ink)' }
const money = (value) => value == null ? 'Not applicable' : formatOrderAmount(value)
const when = (value) => value ? new Date(value).toLocaleDateString('en-US') : 'Not recorded'

export default function ClientActivationPage() {
  const router = useRouter()
  const scopeRef = useRef(null)
  const pendingRef = useRef(null)
  const writingRef = useRef(false)
  const sequenceRef = useRef(0)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(null)
  const [recoveryBlocked, setRecoveryBlocked] = useState(false)
  const [acceptedName, setAcceptedName] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)

  async function load() {
    const sequence = ++sequenceRef.current
    setLoading(true)
    setError('')
    try {
      const response = await activationFetch('/api/client-activation', { cache: 'no-store' })
      const result = await response.json().catch(() => ({}))
      if (sequence !== sequenceRef.current) return
      if (!response.ok) throw new Error(result.error || 'Unable to retrieve your offer.')
      const scope = { audience: 'client', viewerId: result.viewerId, organizationId: result.organization?.id }
      const scopeKey = activationStorageKey(scope)
      if (scopeRef.current && activationStorageKey(scopeRef.current) !== scopeKey) {
        setAcceptedName(''); setAcknowledged(false); setNotice('')
      }
      scopeRef.current = scope
      setData(result)
      try {
        const saved = readPendingActivation(window.sessionStorage, scope)
        pendingRef.current = saved
        setPending(saved)
        setRecoveryBlocked(false)
        setAcceptedName(saved?.acceptedName || '')
        setAcknowledged(saved?.acknowledged === true)
      } catch (err) {
        pendingRef.current = null; setPending(null); setRecoveryBlocked(true)
        setError(err.message || 'Your browser could not recover the saved offer change.')
      }
    } catch (err) {
      if (sequence !== sequenceRef.current) return
      setData(null); scopeRef.current = null; pendingRef.current = null; setPending(null)
      setError(err.name === 'AbortError' ? 'Loading your offer took too long. Please retry.' : err.message || 'Unable to retrieve your offer.')
    } finally { if (sequence === sequenceRef.current) setLoading(false) }
  }
  useEffect(() => { load(); return () => { ++sequenceRef.current } }, [])

  async function submit(action, selectedOrder) {
    if (writingRef.current || loading || recoveryBlocked || !data || !scopeRef.current) return
    const scope = scopeRef.current
    if (scope.viewerId !== data.viewerId || scope.organizationId !== data.organization?.id) return
    writingRef.current = true; setBusy(true); setError(''); setNotice('')
    let request = pendingRef.current
    let sent = false
    try {
      if (!request) {
        const newMode = selectedOrder?.activation_mode === 'acceptance'
        request = {
          action, orderId: selectedOrder.id, expectedRevision: selectedOrder.revision,
          ...(newMode ? { requestId: crypto.randomUUID() } : {}),
          ...(action === 'accept' ? {
            acceptedName: acceptedName.trim(), acknowledged: acknowledged === true,
            ...(newMode ? { termsVersion: selectedOrder.terms_version, termsHash: selectedOrder.terms_hash, offerHash: selectedOrder.offer_hash } : {}),
          } : {}),
        }
        if (request.requestId) {
          savePendingActivation(window.sessionStorage, scope, request)
          pendingRef.current = request; setPending(request)
        }
      }
      sent = true
      const response = await activationFetch('/api/client-activation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
      }, 60000)
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        if (!request.requestId || isDefinitiveActivationFailure(response.status, result)) {
          if (request.requestId) clearPendingActivation(window.sessionStorage, scope)
          pendingRef.current = null; setPending(null)
          await load()
        }
        throw new Error(result.error || 'The server did not confirm this change. Retry the saved request.')
      }
      if (!hasActivationReceipt(result, request)) throw new Error('The response did not include a confirmed receipt. Retry the saved request to check the same decision.')
      if (request.requestId) clearPendingActivation(window.sessionStorage, scope)
      pendingRef.current = null; setPending(null)
      const activated = request.action === 'accept' && result.order.activation_mode === 'acceptance' && result.order.status === 'active'
      await load()
      setNotice(activated
        ? 'Account active. Your acceptance is saved. Billing and remote support setup remain separate.'
        : request.action === 'accept'
          ? 'Your quote acceptance was recorded. Kocre will coordinate the next setup steps.'
          : 'Your decision was recorded.')
      window.dispatchEvent(new Event('kocre:workspace-updated'))
      router.refresh()
    } catch (err) {
      setError(!sent && !pendingRef.current
        ? 'Nothing was sent. ' + (err.message || 'Your browser could not save this change for recovery.')
        : err.name === 'AbortError'
          ? 'We could not confirm the response. Your original decision is saved below; retry it to retrieve the receipt.'
          : err.message || 'We could not confirm your decision. Retry the saved request.')
    } finally { writingRef.current = false; setBusy(false) }
  }

  const order = data?.orders?.find((row) => ['offered', 'accepted', 'onboarding', 'active'].includes(row.status)) || data?.orders?.[0]
  const newMode = order?.activation_mode === 'acceptance'
  const selectedService = data?.selection?.service
  const hasNeeds = Boolean(selectedService || data?.desiredGoals)
  const serviceName = order ? (SERVICE_CATALOG[order.service_key]?.name || 'Custom service') : null
  const activationSynchronized = !order || order.status !== 'active' ||
    (data?.organization?.clientStatus === 'active' && data?.organization?.plan === order.service_key)
  const accountActive = order?.status === 'active' && activationSynchronized
  const setupReady = newMode ? order?.setup_ready === true && data?.organization?.supportReady === true : accountActive
  const internalTest = data?.organization?.isInternalTest === true || order?.is_internal_test === true
  const termsReady = Boolean(order?.terms_text && order?.terms_version && order?.terms_hash && order?.offer_hash)
  const statusLabel = order?.status === 'active'
    ? activationSynchronized ? 'Account active' : 'Finalizing account activation'
    : ORDER_STATUS_LABELS[order?.status] || order?.status
  const locked = busy || loading || Boolean(pending) || recoveryBlocked

  return <div className="activation-page" style={{ maxWidth: 960, minWidth: 0, overflowWrap: 'anywhere' }}>
    <header className="portal-page-header" style={{ marginBottom: 24 }}>
      <h1 style={{ fontSize: '1.65rem', marginBottom: 6 }}>Your offer &amp; activation</h1>
      <p style={muted}>Review your service scope, price and published terms. Your account status and computer support setup are shown separately.</p>
    </header>
    {internalTest && <div role="note" style={{ ...panel, color: '#92400e', background: '#fffbeb' }}><strong>Internal test — no billing</strong><p style={{ marginBottom: 0, ...muted }}>This workspace is marked as a test by Kocre. The offer and acceptance exercise the portal workflow; no payment is collected.</p></div>}
    {loading && <p role="status">Loading your activation record…</p>}
    {error && <div role="alert" style={{ ...panel, color: '#b42318', background: '#fff6f5' }}><p style={{ marginTop: 0 }}>{error}</p><button style={secondary} onClick={load} disabled={busy}>Reload offer</button></div>}
    {notice && <div role="status" style={{ ...panel, color: '#067647', background: '#ecfdf3' }}>{notice}</div>}
    {pending && <section aria-label="Saved decision awaiting receipt" style={{ ...panel, borderColor: '#f2c777', background: '#fffbeb' }}>
      <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Confirm your saved decision</h2>
      <p style={muted}>A previous {pending.action === 'accept' ? 'acceptance' : 'decline'} is awaiting a confirmed receipt. Your original choice, name and offer version are locked. Retrying sends that same saved decision and cannot create a second acceptance.</p>
      {pending.acceptedName && <p style={muted}><strong>Submitted name:</strong> {pending.acceptedName}</p>}
      <button style={actionStyle} disabled={busy || loading || recoveryBlocked} onClick={() => submit()}>{busy ? 'Checking receipt…' : 'Retry saved decision'}</button>
    </section>}

    {!loading && data && !order && <section style={panel}>
      <h2 style={{ marginTop: 0 }}>{hasNeeds ? 'Kocre is reviewing your goals' : 'Tell Kocre what you need'}</h2>
      <p style={muted}>{hasNeeds
        ? 'Your needs are saved. Kocre will publish a written offer here with the proposed service, scope, price and terms. Your account activates when the designated signer accepts a new offer.'
        : 'Start with the outcome you want. You can describe your goals before choosing a service; Kocre can recommend the service in your offer.'}</p>
      {data.desiredGoals && <p style={{ ...muted, whiteSpace: 'pre-wrap' }}><strong>Your goals:</strong>{'\n'}{data.desiredGoals}</p>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}><Link href="/signup" style={{ color: 'var(--teal)', fontWeight: 600 }}>{hasNeeds ? 'Update your goals' : 'Describe your goals'} →</Link><Link href="/portal/services" style={{ color: 'var(--teal)' }}>Review services →</Link></div>
    </section>}

    {order && <section style={panel}>
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'start', gap: 14 }}>
        <div><div style={{ fontSize: '.82rem', color: 'var(--ink-muted)' }}>Written service offer</div><h2 style={{ margin: '6px 0 2px' }}>{serviceName}</h2><p style={{ ...muted, margin: 0 }}>{order.supported_users} supported {order.supported_users === 1 ? 'person' : 'people'}</p></div>
        <span className="ticket-platform" style={{ background: accountActive ? '#ecfdf3' : '#eef4ff', color: accountActive ? '#067647' : '#1d4ed8' }}>{statusLabel}</span>
      </div>
      {internalTest && <p style={muted}>The amounts below are test offer values. This workspace is excluded from billing.</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: 12, marginTop: 18 }}>
        <div><div style={muted}>Monthly fee</div><strong>{money(order.monthly_cents)}</strong></div>
        <div><div style={muted}>One-time setup</div><strong>{money(order.setup_cents)}</strong></div>
        {order.one_time_cents != null && <div><div style={muted}>One-time service</div><strong>{money(order.one_time_cents)}</strong></div>}
      </div>
      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14, marginTop: 18 }}>
        <h3 style={{ fontSize: '1rem' }}>Included service scope</h3><p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{order.scope_summary}</p>
        {order.exclusions && <><h3 style={{ fontSize: '1rem' }}>Not included</h3><p style={{ whiteSpace: 'pre-wrap', ...muted }}>{order.exclusions}</p></>}
        {order.external_costs && <><h3 style={{ fontSize: '1rem' }}>Separate provider costs</h3><p style={{ whiteSpace: 'pre-wrap', ...muted }}>{order.external_costs}</p></>}
        <p style={muted}>Support hours: {order.support_window}. Offer expires {when(order.quote_valid_until)}.</p>
        <p style={muted}>{newMode ? 'Acceptance confirms this fixed offer and its published terms, activates your account, and records your consent. Billing and computer support setup are separate; accepting does not charge a card or enable access to a computer.' : 'This earlier quote follows the original onboarding process. Quote acceptance does not collect payment or replace an executed services agreement; Kocre verifies those records before activation.'}</p>
      </div>
      {newMode && <section aria-label="Published offer terms" style={{ borderTop: '1px solid var(--border)', paddingTop: 14, marginTop: 12 }}>
        <h3 style={{ fontSize: '1rem' }}>Published terms</h3>
        <p style={muted}>Version {order.terms_version || 'unavailable'} · These terms are saved with this offer.</p>
        {termsReady ? <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.75, padding: 16, borderRadius: 10, background: '#f8fafc', border: '1px solid var(--border)' }}>{order.terms_text}</div> : <p role="alert" style={{ color: '#b42318', lineHeight: 1.7 }}>The complete terms are unavailable. Please reload the offer or contact Kocre before accepting.</p>}
      </section>}
      {order.status === 'offered' && <div style={{ borderTop: '1px solid var(--border)', paddingTop: 18, marginTop: 18 }}>
        {data?.canAccept ? <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <legend style={{ fontSize: '1rem', fontWeight: 700, padding: '0 0 10px' }}>{newMode ? 'Accept terms & activate your account' : 'Accept this commercial quote'}</legend>
          <p style={muted}>{newMode ? 'Review the complete offer and terms above, then enter your name and confirm your authority.' : 'Acceptance confirms the scope and price for Kocre to prepare onboarding. Finalized agreements, payment and setup are verified before activation.'}</p>
          <div style={{ display: 'grid', gap: 6, marginBottom: 12 }}><label htmlFor="offer-accepted-name">Your full name</label><input id="offer-accepted-name" autoComplete="name" value={acceptedName} onChange={(event) => setAcceptedName(event.target.value)} placeholder="Full name" maxLength={120} style={{ width: '100%', minWidth: 0, padding: 11, border: '1px solid var(--border)', borderRadius: 8, font: 'inherit' }} /></div>
          <label htmlFor="offer-acknowledged" style={{ display: 'flex', alignItems: 'start', gap: 10, marginBottom: 16, fontSize: '.9rem', lineHeight: 1.7 }}>
            <input id="offer-acknowledged" type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} style={{ marginTop: 5, flexShrink: 0 }} />
            <span>{newMode ? `I have read and accept this offer, its scope and prices, and the published terms (${order.terms_version}). I am authorized to accept on behalf of my organization.` : 'I am authorized to accept this written scope and price on behalf of my organization.'}</span>
          </label>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <button style={actionStyle} disabled={locked || !acknowledged || acceptedName.trim().length < 2 || (newMode && !termsReady)} onClick={() => submit('accept', order)}>{busy ? 'Recording…' : newMode ? 'Accept terms & activate account' : 'Accept quote'}</button>
            <button disabled={locked} onClick={() => submit('decline', order)} style={secondary}>Decline offer</button>
          </div>
        </fieldset> : <p style={muted}>Only the client portal user designated by Kocre on this offer can accept or decline it. Contact Kocre if the authorized signer must change.</p>}
      </div>}
      {order.accepted_at && <p style={{ ...muted, borderTop: '1px solid var(--border)', paddingTop: 16, marginTop: 20 }}>Accepted by <strong>{order.accepted_name || 'the designated signer'}</strong> on {when(order.accepted_at)}{newMode ? ` · Terms ${order.terms_version}` : ''}.</p>}
      {['declined', 'withdrawn', 'expired'].includes(order.status) && <p style={muted}>This offer is no longer open for acceptance. Kocre can review your needs and publish a new offer.</p>}
    </section>}

    {order && ['accepted', 'onboarding', 'active'].includes(order.status) && <section style={panel}>
      <h2 style={{ marginTop: 0 }}>{newMode ? setupReady ? 'Remote support setup verified' : 'Remote support setup pending' : 'Service activation progress'}</h2>
      {newMode && <p style={{ padding: 12, background: accountActive ? '#ecfdf3' : '#eef4ff', color: accountActive ? '#067647' : '#1d4ed8', borderRadius: 8 }}><strong>{accountActive ? 'Account active' : 'Account activation pending'}</strong>{accountActive ? ` since ${when(order.activated_at || order.accepted_at)}. Your accepted offer is saved.` : '. Reload to check the latest status.'}</p>}
      <p style={muted}>{newMode ? 'Account activation records your accepted service. Kocre still verifies the setup and access needed for support. Each computer’s connection and approved support scope are shown in Computers.' : 'Your quote has been accepted. Checked items below represent evidence Kocre has recorded during onboarding.'}</p>
      <div style={{ display: 'grid', gap: 14 }}>
        <div><strong>{order.agreement_verified_at ? '✓' : '○'} Final service agreement verification</strong><p style={{ margin: '2px 0', ...muted }}>{order.agreement_verified_at ? 'Executed agreement verified by Kocre.' : newMode ? 'Your offer terms are accepted. Any separate finalized service agreement is verified during support setup.' : 'Awaiting finalized agreement verification; draft documents do not count.'}</p></div>
        <div><strong>{order.payment_verified_at ? '✓' : '○'} {internalTest ? 'Billing excluded for this test' : 'Billing verification'}</strong><p style={{ margin: '2px 0', ...muted }}>{internalTest ? 'No payment is required or collected for this internal workflow test.' : order.payment_verified_at ? 'An external payment receipt was verified by Kocre.' : 'Billing has not been verified. The portal has not charged your card.'}</p></div>
        {checksFor(order.service_key).map(([key, label]) => {
          const checked = Boolean(order.check_evidence?.[key]?.verifiedAt)
          return <div key={key}><strong>{checked ? '✓' : '○'} {label}</strong><p style={{ margin: '2px 0', ...muted }}>{checked ? 'Verified by Kocre.' : 'Kocre will confirm this during setup.'}</p></div>
        })}
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 22 }}><Link href="/portal/computers" style={actionStyle}>{setupReady ? 'View computers' : 'Set up a computer'} →</Link><Link href="/portal/tickets/new" style={{ color: 'var(--teal)', alignSelf: 'center' }}>Contact support →</Link></div>
      {!newMode && order.status === 'active' && <p role="status" style={{ ...muted, marginTop: 18 }}>{activationSynchronized ? 'Your service completed the original agreement, payment and readiness checks.' : 'Kocre is completing the final account synchronization before support is shown as active.'}</p>}
    </section>}
    <p style={muted}>Questions about your offer? <a href="mailto:hello@kocreit.com?subject=Kocre%20service%20activation">Contact Kocre IT</a>.</p>
    <style jsx>{`
      .activation-page button:disabled { opacity: .58; cursor: not-allowed !important; }
      .activation-page a { overflow-wrap: anywhere; }
      @media (max-width: 480px) { .activation-page { width: 100%; } }
    `}</style>
  </div>
}
