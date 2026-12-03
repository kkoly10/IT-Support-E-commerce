'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { createClient } from '../../../lib/supabase/client'
import { activationBlockers, checksFor, formatOrderAmount, ORDER_STATUS_LABELS } from '../../../lib/client-activation.js'
import { calculateEstimate, SERVICE_CATALOG } from '../../../lib/service-catalog.js'
import { activationFetch, activationStorageKey, clearPendingActivation, hasActivationReceipt, isDefinitiveActivationFailure, readPendingActivation, savePendingActivation } from '../../../lib/activation-request-client.mjs'
import ServiceRequestSummary from '../../components/ServiceRequestSummary'

const style = {
  panel: { padding: 20, border: '1px solid var(--border)', borderRadius: 12, background: '#fff', marginBottom: 18, minWidth: 0 },
  input: { width: '100%', minWidth: 0, padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, font: 'inherit', lineHeight: 1.6 },
  button: { background: 'var(--teal)', color: '#fff', minHeight: 44, padding: '10px 14px', border: 0, borderRadius: 8, cursor: 'pointer', fontWeight: 600 },
  muted: { color: 'var(--ink-muted)', fontSize: '.88rem', lineHeight: 1.7 },
}
const DEFAULT_EXCLUSIONS = 'Hardware, third-party licenses and out-of-scope projects are separately quoted.'
const DEFAULT_COSTS = 'Third-party licenses, endpoint security, backup storage and cloud usage are separate unless explicitly included.'
const DEFAULT_WINDOW = 'Weekdays 9:00 AM–6:00 PM Eastern, excluding US holidays'
const ACTION_LABELS = { offer: 'offer publication', withdraw: 'offer withdrawal', record_agreement: 'agreement verification', record_payment: 'payment verification', verify_check: 'readiness verification', complete_setup: 'support setup completion' }
function Field({ id, label, children, help }) {
  return <div style={{ display: 'grid', gap: 6, marginBottom: 14, fontSize: '.9rem', minWidth: 0 }}><label htmlFor={id} style={{ fontWeight: 600 }}>{label}</label>{children}{help && <p style={{ ...style.muted, margin: 0 }}>{help}</p>}</div>
}
function moneyInput(id, value, onChange, placeholder = '0.00') {
  return <input id={id} inputMode="decimal" type="number" min="0" max="1000000" step=".01" value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} style={style.input} />
}
function toCents(value) {
  if (value === '' || value === null || value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number * 100) : null
}
const fromCents = (value) => value == null ? '' : String(value / 100)

export default function AdminActivationPage() {
  const requestSequence = useRef(0)
  const scopeRef = useRef(null)
  const pendingRef = useRef(null)
  const rejectedOfferDraftRef = useRef(null)
  const writingRef = useRef(false)
  const [orgs, setOrgs] = useState([])
  const [orgId, setOrgId] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(null)
  const [recoveryBlocked, setRecoveryBlocked] = useState(false)
  const [service, setService] = useState('')
  const [users, setUsers] = useState('1')
  const [scopeSummary, setScopeSummary] = useState('')
  const [exclusions, setExclusions] = useState(DEFAULT_EXCLUSIONS)
  const [externalCosts, setExternalCosts] = useState(DEFAULT_COSTS)
  const [supportWindow, setSupportWindow] = useState(DEFAULT_WINDOW)
  const [pricingExplanation, setPricingExplanation] = useState('')
  const [termsText, setTermsText] = useState('')
  const [authorizedSignerUserId, setAuthorizedSignerUserId] = useState('')
  const [monthly, setMonthly] = useState('')
  const [setup, setSetup] = useState('0')
  const [oneTime, setOneTime] = useState('')
  const [agreementRef, setAgreementRef] = useState('')
  const [paymentRef, setPaymentRef] = useState('')
  const [evidenceByKey, setEvidenceByKey] = useState({})
  const [agreementAttested, setAgreementAttested] = useState(false)
  const [paymentAttested, setPaymentAttested] = useState(false)

  function resetForm(selection = {}, saved = null) {
    const estimate = calculateEstimate(selection || {})
    const offer = saved?.action === 'offer' ? saved : null
    setService(offer?.service || estimate.service || '')
    setUsers(String(offer?.users || estimate.users || 1))
    setScopeSummary(offer?.scopeSummary || '')
    setExclusions(offer?.exclusions ?? DEFAULT_EXCLUSIONS)
    setExternalCosts(offer?.externalCosts ?? DEFAULT_COSTS)
    setSupportWindow(offer?.supportWindow ?? DEFAULT_WINDOW)
    setPricingExplanation(offer?.pricingExplanation || '')
    setTermsText(offer?.termsText || '')
    setAuthorizedSignerUserId(offer?.authorizedSignerUserId || '')
    setMonthly(offer ? fromCents(offer.monthlyCents) : estimate.monthly === null ? '' : String(estimate.monthly))
    setSetup(offer ? fromCents(offer.setupCents) : String(estimate.setup ?? 0))
    setOneTime(offer ? fromCents(offer.oneTimeCents) : estimate.oneTime === null ? '' : String(estimate.oneTime))
    setAgreementRef(saved?.action === 'record_agreement' ? saved.reference : '')
    setPaymentRef(saved?.action === 'record_payment' ? saved.reference : '')
    setAgreementAttested(saved?.action === 'record_agreement' && saved.attested === true)
    setPaymentAttested(saved?.action === 'record_payment' && saved.attested === true)
    setEvidenceByKey(saved?.action === 'verify_check' ? { [saved.checkKey]: saved.evidence } : {})
  }

  useEffect(() => {
    let cancelled = false
    async function listOrgs() {
      try {
        const supabase = createClient()
        const { data: rows, error: loadError } = await supabase.from('organizations')
          .select('id, name, client_status').order('created_at', { ascending: false })
        if (cancelled) return
        if (loadError) throw new Error('Unable to list organizations. Confirm you are signed in as an administrator.')
        setOrgs(rows || [])
        const searchId = new URLSearchParams(window.location.search).get('organizationId')
        setOrgId(rows?.find((row) => row.id === searchId)?.id || rows?.[0]?.id || '')
      } catch (err) { if (!cancelled) setError(err.message || 'Unable to list organizations.') }
      finally { if (!cancelled) setLoading(false) }
    }
    listOrgs()
    return () => { cancelled = true; ++requestSequence.current }
  }, [])

  async function load(selectedId) {
    if (!selectedId) return
    const sequence = ++requestSequence.current
    setLoading(true); setError('')
    try {
      const response = await activationFetch('/api/client-activation?organizationId=' + encodeURIComponent(selectedId), { cache: 'no-store' })
      const result = await response.json().catch(() => ({}))
      if (sequence !== requestSequence.current) return
      if (!response.ok) throw new Error(result.error || 'Unable to load activation record.')
      if (!result.isAdmin || result.organization?.id !== selectedId) throw new Error('This client record is not available to your administrator account.')
      const scope = { audience: 'admin', viewerId: result.viewerId, organizationId: result.organization.id }
      activationStorageKey(scope)
      // A known rejection releases the request ID, not the operator's draft.
      // Restore it only after the GET proves this is still the same viewer
      // and customer, using the refreshed authority and discovery revision.
      const rejected = rejectedOfferDraftRef.current
      const sameDraftScope = rejected && rejected.scope.viewerId === scope.viewerId &&
        rejected.scope.organizationId === scope.organizationId
      if (rejected && !sameDraftScope) rejectedOfferDraftRef.current = null
      scopeRef.current = scope
      setData(result)
      try {
        const saved = readPendingActivation(window.sessionStorage, scope)
        pendingRef.current = saved; setPending(saved); setRecoveryBlocked(false)
        if (saved) {
          rejectedOfferDraftRef.current = null
          resetForm(result.selection, saved)
        } else if (sameDraftScope) {
          const signerStillEligible = (result.signerCandidates || []).some((person) => person.id === rejected.request.authorizedSignerUserId)
          resetForm(result.selection, { ...rejected.request, authorizedSignerUserId: signerStillEligible ? rejected.request.authorizedSignerUserId : '' })
          setNotice(rejected.request.expectedRequestRevision !== result.requestRevision
            ? 'Your offer draft is preserved. The customer request changed; review the latest goals and service needs before publishing again.'
            : !signerStillEligible
              ? 'Your offer draft is preserved. Choose a currently eligible client signer before publishing again.'
              : 'Your offer draft is preserved. Correct the validation error and publish again.')
        } else resetForm(result.selection)
      } catch (err) {
        pendingRef.current = null; setPending(null); setRecoveryBlocked(true); resetForm(result.selection)
        setError(err.message || 'Your browser could not recover the pending offer change.')
      }
    } catch (err) {
      if (sequence !== requestSequence.current) return
      setError(err.name === 'AbortError' ? 'Loading this record took too long. Please retry.' : err.message || 'Unable to load activation record.')
      setData(null); scopeRef.current = null; pendingRef.current = null; setPending(null); resetForm()
    } finally { if (sequence === requestSequence.current) setLoading(false) }
  }

  function switchCustomer(nextOrgId) {
    if (writingRef.current || pendingRef.current) return
    ++requestSequence.current
    scopeRef.current = null; pendingRef.current = null; rejectedOfferDraftRef.current = null
    setData(null); setPending(null); setError(''); setNotice(''); setRecoveryBlocked(false); resetForm()
    setOrgId(nextOrgId)
    const url = new URL(window.location.href)
    url.searchParams.set('organizationId', nextOrgId)
    window.history.replaceState(null, '', url.pathname + url.search)
  }
  useEffect(() => { load(orgId) }, [orgId])

  function chooseService(nextService, nextUsers) {
    const count = Number(nextUsers)
    setUsers(nextService === 'one_time' ? '1' : String(nextUsers))
    setService(nextService)
    if (!nextService || !Number.isInteger(count) || count < 1 || count > 250) return
    const estimate = calculateEstimate({ service: nextService, users: count })
    setService(estimate.service)
    setMonthly(estimate.monthly === null ? '' : String(estimate.monthly))
    setSetup(String(estimate.setup ?? 0))
    setOneTime(estimate.oneTime === null ? '' : String(estimate.oneTime))
  }

  const order = data?.orders?.find((row) => ['offered', 'accepted', 'onboarding', 'active'].includes(row.status)) || data?.orders?.[0]
  const pendingOrActive = Boolean(order && ['offered', 'accepted', 'onboarding', 'active'].includes(order.status))
  const newMode = order?.activation_mode === 'acceptance'
  const internalTest = data?.organization?.isInternalTest === true || order?.is_internal_test === true
  const setupReady = newMode ? order?.setup_ready === true && data?.organization?.supportReady === true : order?.status === 'active'
  const blockers = newMode ? order?.setup_blockers || [] : order?.status === 'onboarding' ? activationBlockers(order) : []
  const locked = busy || loading || Boolean(pending) || recoveryBlocked
  const showEvidence = order && (order.status === 'onboarding' || (newMode && order.status === 'active' && !setupReady))

  async function perform(action, details = {}) {
    if (writingRef.current || loading || recoveryBlocked || !data || !scopeRef.current) return
    const scope = scopeRef.current
    if (scope.viewerId !== data.viewerId || scope.organizationId !== orgId || data.organization?.id !== orgId) return
    writingRef.current = true; setBusy(true); setError(''); setNotice('')
    let payload = pendingRef.current
    let sent = false
    try {
      if (!payload) {
        payload = {
          action, organizationId: orgId,
          ...(action === 'offer' || newMode ? { requestId: crypto.randomUUID() } : {}),
          ...(action === 'offer' ? {
            expectedRequestRevision: data.requestRevision, service, users: Number(users),
            scopeSummary, exclusions, externalCosts, supportWindow, pricingExplanation, termsText,
            authorizedSignerUserId,
            monthlyCents: toCents(monthly), setupCents: toCents(setup), oneTimeCents: toCents(oneTime),
          } : { orderId: order.id, expectedRevision: order.revision, ...details }),
        }
        if (payload.requestId) {
          savePendingActivation(window.sessionStorage, scope, payload)
          pendingRef.current = payload; setPending(payload)
          rejectedOfferDraftRef.current = null
        }
      }
      sent = true
      const response = await activationFetch('/api/client-activation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      }, 60000)
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        if (!payload.requestId || isDefinitiveActivationFailure(response.status, result)) {
          if (payload.requestId) clearPendingActivation(window.sessionStorage, scope)
          pendingRef.current = null; setPending(null)
          if (payload.action === 'offer') rejectedOfferDraftRef.current = { scope, request: payload }
          await load(scope.organizationId)
        }
        throw new Error(result.error || 'The server did not confirm this change. Retry the saved request.')
      }
      if (!hasActivationReceipt(result, payload)) throw new Error('No confirmed receipt was returned. Retry the saved change to retrieve its original result.')
      if (payload.requestId) clearPendingActivation(window.sessionStorage, scope)
      pendingRef.current = null; setPending(null); rejectedOfferDraftRef.current = null
      await load(scope.organizationId)
      setNotice(result.message || (payload.action === 'offer' ? 'Offer and published terms saved in the customer portal. No email was sent.' : 'The change is saved. Account status, billing and support readiness remain separate.'))
      window.dispatchEvent(new Event('kocre:workspace-updated'))
    } catch (err) {
      setError(!sent && !pendingRef.current
        ? 'Nothing was sent. ' + (err.message || 'Your browser could not save this change for recovery.')
        : err.name === 'AbortError' ? 'The response was not confirmed. Retry the saved change to retrieve the same receipt.' : err.message || 'Unable to confirm this change. Retry the saved request.')
    } finally { writingRef.current = false; setBusy(false) }
  }

  return <div className="admin-activation" style={{ maxWidth: 1050, minWidth: 0, overflowWrap: 'anywhere' }}>
    <header className="admin-page-header" style={{ marginBottom: 20 }}><div><h1 className="admin-page-title">Client Activation</h1><p className="admin-page-desc">Review the customer’s goals, publish a service offer and terms, then verify support setup after account acceptance.</p></div></header>
    <section style={style.panel}>
      <Field id="activation-organization" label="Customer organization"><select id="activation-organization" value={orgId} disabled={busy || Boolean(pending)} onChange={(event) => switchCustomer(event.target.value)} style={style.input}>{!orgs.length && <option value="">No organizations available</option>}{orgs.map((org) => <option key={org.id} value={org.id}>{org.name} — {org.client_status}</option>)}</select></Field>
      {orgId && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}><Link href={'/admin/onboarding?organizationId=' + encodeURIComponent(orgId)} style={{ color: 'var(--teal)' }}>Detailed onboarding →</Link><Link href={'/admin/computers?organizationId=' + encodeURIComponent(orgId)} style={{ color: 'var(--teal)' }}>Customer computers →</Link></div>}
    </section>
    {internalTest && <div role="note" style={{ ...style.panel, background: '#fffbeb', color: '#92400e' }}><strong>Internal test — no billing</strong><p style={{ ...style.muted, marginBottom: 0 }}>Kocre marked this workspace for workflow testing. Accepting the offer activates its account. Billing is disabled for this test. Support readiness still requires genuine evidence; actual computer access requires a separately approved test scope.</p></div>}
    {error && <div role="alert" style={{ ...style.panel, background: '#fff6f5', color: '#b42318' }}><p style={{ marginTop: 0 }}>{error}</p>{orgId && <button style={style.button} disabled={busy} onClick={() => load(orgId)}>Reload client record</button>}</div>}
    {notice && <div role="status" style={{ ...style.panel, background: '#ecfdf3', color: '#067647' }}>{notice}</div>}
    {loading && <p role="status">Loading client activation…</p>}
    {pending && <section aria-label="Saved activation change awaiting receipt" style={{ ...style.panel, borderColor: '#f2c777', background: '#fffbeb' }}>
      <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Confirm the saved {ACTION_LABELS[pending.action] || 'change'}</h2>
      <p style={style.muted}>A previous submission is awaiting a receipt. The customer and original details are locked. Retry sends the same saved request, even after a reload; it does not create another offer or apply the action twice.</p>
      {pending.action === 'offer' && <p style={style.muted}><strong>{SERVICE_CATALOG[pending.service]?.name || pending.service}</strong> · {pending.users} supported people. The original scope, prices, terms and designated signer are saved.</p>}
      <button style={style.button} disabled={busy || loading || recoveryBlocked} onClick={() => perform()}>{busy ? 'Checking receipt…' : 'Retry saved change'}</button>
    </section>}
    {!loading && data && <ServiceRequestSummary selection={data.selection} desiredGoals={data.desiredGoals} operator />}
    {!loading && data && !pendingOrActive && data.organization?.clientStatus !== 'active' && <section style={style.panel}>
      <h2 style={{ marginTop: 0 }}>Publish a written offer</h2>
      <p style={style.muted}>Choose the service that fits the customer’s goals. The customer does not need to select a plan first. Publishing saves the offer and its terms in the client portal; it sends no email and creates no charge.</p>
      <form onSubmit={(event) => { event.preventDefault(); perform('offer') }}>
        <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <div className="offer-grid">
            <Field id="offer-service" label="Service to offer"><select id="offer-service" value={service} required onChange={(event) => chooseService(event.target.value, users)} style={style.input}><option value="">Choose the appropriate service</option>{Object.entries(SERVICE_CATALOG).map(([key, item]) => <option value={key} key={key}>{item.name}</option>)}</select></Field>
            <Field id="offer-users" label="Supported people" help="More than 10 people use a Custom offer."><input id="offer-users" type="number" min="1" max="250" step="1" value={users} readOnly={service === 'one_time'} required onChange={(event) => chooseService(service, event.target.value)} style={style.input} /></Field>
          </div>
          <Field id="offer-signer" label="Authorized client signer" help="Only this specific portal member can accept or decline the offer."><select id="offer-signer" value={authorizedSignerUserId} required onChange={(event) => setAuthorizedSignerUserId(event.target.value)} style={style.input}><option value="">Choose the account authorized to accept</option>{(data.signerCandidates || []).map((person) => <option key={person.id} value={person.id}>{person.full_name || person.email} ({person.email})</option>)}</select></Field>
          {!data.signerCandidates?.length && <p role="status" style={style.muted}>This organization needs a client portal member before you can designate a signer.</p>}
          <Field id="offer-scope" label="Included scope" help="Describe the specific covered computers, systems and work."><textarea id="offer-scope" value={scopeSummary} onChange={(event) => setScopeSummary(event.target.value)} rows={4} minLength={12} maxLength={8000} required placeholder={SERVICE_CATALOG[service]?.description || 'Describe the actual work Kocre is offering'} style={style.input} /></Field>
          <Field id="offer-exclusions" label="Exclusions"><textarea id="offer-exclusions" value={exclusions} onChange={(event) => setExclusions(event.target.value)} rows={2} maxLength={4000} style={style.input} /></Field>
          <Field id="offer-costs" label="External provider costs"><textarea id="offer-costs" value={externalCosts} onChange={(event) => setExternalCosts(event.target.value)} rows={2} maxLength={4000} style={style.input} /></Field>
          <Field id="offer-window" label="Staffed support window"><input id="offer-window" value={supportWindow} onChange={(event) => setSupportWindow(event.target.value)} maxLength={500} style={style.input} /></Field>
          <div className="offer-grid">
            {service !== 'one_time' && <Field id="offer-monthly" label="Monthly USD">{moneyInput('offer-monthly', monthly, setMonthly, 'For recurring support')}</Field>}
            <Field id="offer-setup" label="Setup USD">{moneyInput('offer-setup', setup, setSetup)}</Field>
            {['one_time', 'custom'].includes(service) && <Field id="offer-one-time" label="One-time USD">{moneyInput('offer-one-time', oneTime, setOneTime, 'For one-time work')}</Field>}
          </div>
          <Field id="offer-pricing" label="Pricing explanation for any negotiated rate"><textarea id="offer-pricing" value={pricingExplanation} onChange={(event) => setPricingExplanation(event.target.value)} rows={2} maxLength={500} style={style.input} /></Field>
          <Field id="offer-terms" label="Published offer terms" help="Paste the finalized terms the designated signer must accept. The full text is shown inline to the customer and fixed to this offer. Do not paste an unfinished draft agreement."><textarea id="offer-terms" value={termsText} onChange={(event) => setTermsText(event.target.value)} rows={10} minLength={20} maxLength={20000} required placeholder="Enter the complete terms for this exact service offer." style={style.input} /></Field>
          <p style={style.muted}>Acceptance activates the customer’s account. Billing, verified computer access and support readiness remain separate. This offer is valid for 30 days; changing it requires withdrawing it and publishing a new offer.</p>
          <button type="submit" style={style.button} disabled={locked || !service || !authorizedSignerUserId || scopeSummary.trim().length < 12 || termsText.trim().length < 20 || !Number.isInteger(Number(users)) || Number(users) < 1 || Number(users) > 250}>{busy ? 'Publishing…' : 'Publish offer in client portal'}</button>
        </fieldset>
      </form>
    </section>}
    {!loading && data && !pendingOrActive && data.organization?.clientStatus === 'active' && <section style={style.panel}><h2>Account already active</h2><p style={style.muted}>Existing active clients require a separate renewal or change order. Publishing another initial offer is unavailable here.</p></section>}

    {order && <section style={style.panel}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div><h2 style={{ margin: '0 0 6px' }}>{SERVICE_CATALOG[order.service_key]?.name || order.service_key} · {order.supported_users} people</h2><p style={style.muted}>{order.status === 'active' ? 'Account active' : ORDER_STATUS_LABELS[order.status] || order.status} · Offer ID: {order.id}</p></div>
        <strong>{order.monthly_cents != null ? formatOrderAmount(order.monthly_cents) + '/month' : formatOrderAmount(order.one_time_cents)}</strong>
      </div>
      <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{order.scope_summary}</p>
      {newMode && <details style={{ margin: '16px 0' }}><summary style={{ cursor: 'pointer', fontWeight: 600 }}>Published terms · {order.terms_version}</summary><div style={{ padding: '14px 0', whiteSpace: 'pre-wrap', lineHeight: 1.75 }}>{order.terms_text}</div></details>}
      {order.status === 'offered' && <><p style={style.muted}>The offer is visible to the client in Offer & Activation. Acceptance by the designated signer {newMode ? 'activates the account while support setup remains pending' : 'starts the original onboarding process'}. Publishing sends no email.</p><button disabled={locked} onClick={() => perform('withdraw')} style={style.button}>Withdraw unaccepted offer</button></>}
      {order.accepted_at && <p style={style.muted}>Accepted by {order.accepted_name || 'the designated authorized signer'} at {new Date(order.accepted_at).toLocaleString('en-US')}.{newMode ? ' Published terms acceptance is saved with the offer.' : ' Commercial quote acceptance is not the executed MSA.'}</p>}
      {order.status === 'accepted' && !newMode && <button disabled={locked} style={style.button} onClick={() => perform('begin_onboarding')}>Start client onboarding</button>}
      {newMode && order.status === 'active' && <p role="status" style={{ padding: 14, borderRadius: 8, background: setupReady ? '#ecfdf3' : '#eef4ff', color: setupReady ? '#067647' : '#1d4ed8' }}><strong>Account active</strong> · {setupReady ? 'Remote support setup verified' : 'Remote support setup pending'}. Billing status: {internalTest ? 'Internal test — no billing' : data.organization?.paymentStatus || 'Not started'}.</p>}
    </section>}

    {showEvidence && <section style={style.panel}>
      {!newMode && data?.organization?.clientStatus !== 'onboarding' && <div role="alert" style={{ padding: 14, marginBottom: 16, background: '#fff4e6', borderRadius: 8 }}><strong>Onboarding synchronization incomplete.</strong><p style={style.muted}>The order is saved but the client account is not yet in onboarding.</p><button style={style.button} disabled={locked} onClick={() => perform('begin_onboarding')}>Repair onboarding synchronization</button></div>}
      <h2 style={{ marginTop: 0 }}>{newMode ? 'Support setup evidence' : 'Activation evidence'}</h2>
      <p style={style.muted}>Record only evidence you have verified. Account acceptance does not establish payment, an executed external agreement or operational computer access.</p>
      <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {!internalTest && <div className="offer-grid">
          <div><h3>Executed agreement</h3><p style={style.muted}>{order.agreement_verified_at ? 'Verified: ' + order.agreement_reference : 'Use the finalized executed agreement. Draft MSA/DPA acknowledgements do not count.'}</p>{!order.agreement_verified_at && <>
            <Field id="activation-agreement-ref" label="Final executed agreement reference"><input id="activation-agreement-ref" value={agreementRef} onChange={(event) => setAgreementRef(event.target.value)} maxLength={1000} placeholder="Signed file ID / contract reference" style={style.input} /></Field>
            <label htmlFor="activation-agreement-attested" style={style.muted}><input id="activation-agreement-attested" type="checkbox" checked={agreementAttested} onChange={(event) => setAgreementAttested(event.target.checked)} /> I verified the executed non-draft agreement.</label>
            <p><button style={style.button} disabled={locked || !agreementAttested || agreementRef.trim().length < 8} onClick={() => perform('record_agreement', { reference: agreementRef, attested: true })}>Record agreement verification</button></p>
          </>}</div>
          <div><h3>Payment verification</h3><p style={style.muted}>{order.payment_verified_at ? 'Verified: ' + order.payment_reference : 'Verify an external invoice or receipt. The portal does not collect this payment.'}</p>{!order.payment_verified_at && <>
            <Field id="activation-payment-ref" label="External payment reference"><input id="activation-payment-ref" value={paymentRef} onChange={(event) => setPaymentRef(event.target.value)} maxLength={1000} placeholder="Paid invoice / transaction reference" style={style.input} /></Field>
            <label htmlFor="activation-payment-attested" style={style.muted}><input id="activation-payment-attested" type="checkbox" checked={paymentAttested} onChange={(event) => setPaymentAttested(event.target.checked)} /> I checked the actual payment ledger or receipt.</label>
            <p><button style={style.button} disabled={locked || !paymentAttested || paymentRef.trim().length < 8} onClick={() => perform('record_payment', { reference: paymentRef, attested: true })}>Record payment verification</button></p>
          </>}</div>
        </div>}
        <h3>Service-specific readiness</h3>
        {checksFor(order.service_key).map(([key, label]) => {
          const verified = order.check_evidence?.[key]
          return <div key={key} style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
            <strong>{verified?.verifiedAt ? '✓ ' : '○ '}{label}</strong>
            {verified?.verifiedAt ? <p style={style.muted}>Verified: {verified.evidence}</p> : <div style={{ marginTop: 10 }}>
              <Field id={'activation-evidence-' + key} label={label + ' — evidence'}><input id={'activation-evidence-' + key} value={evidenceByKey[key] || ''} onChange={(event) => setEvidenceByKey((previous) => ({ ...previous, [key]: event.target.value }))} maxLength={1000} placeholder="Device, ticket or checklist evidence reference" style={style.input} /></Field>
              <button disabled={locked || (evidenceByKey[key] || '').trim().length < 8} style={style.button} onClick={() => perform('verify_check', { checkKey: key, evidence: evidenceByKey[key] })}>Verify {label.toLowerCase()}</button>
            </div>}
          </div>
        })}
        <div style={{ padding: 15, borderRadius: 10, background: blockers.length ? '#fffaeb' : '#ecfdf3' }}>
          <strong>{blockers.length ? `${blockers.length} support setup requirements remaining` : 'All required evidence has been recorded'}</strong>
          {blockers.length > 0 && <ul style={{ paddingLeft: 20, lineHeight: 1.7 }}>{blockers.map((item) => <li key={item}>{item}</li>)}</ul>}
          <button style={{ ...style.button, marginTop: 12 }} disabled={locked || blockers.length > 0} onClick={() => perform(newMode ? 'complete_setup' : 'activate')}>{newMode ? 'Complete verified support setup' : 'Activate customer support'}</button>
        </div>
        {internalTest && <p style={style.muted}>This workflow test keeps support readiness pending until every genuine evidence requirement is met. Do not enter invented payment or agreement references. Use Customer computers to review any separately authorized test enrollment.</p>}
      </fieldset>
    </section>}
    {!newMode && order?.status === 'active' && <section style={style.panel}>
      {data?.organization?.clientStatus !== 'active' || data?.organization?.plan !== order.service_key ? <div role="alert" style={{ padding: 14, background: '#fff4e6', borderRadius: 8 }}><h2>Activation synchronization incomplete</h2><p style={style.muted}>The service order is active but the customer account has not reflected the activation.</p><button style={style.button} disabled={locked} onClick={() => perform('activate')}>Repair activation synchronization</button></div> : <><h2>Service setup verified</h2><p style={style.muted}>This earlier service completed the agreement, payment and readiness checks on {new Date(order.activated_at).toLocaleString('en-US')}. <Link href="/admin/tickets">Open ticket operations →</Link></p></>}
    </section>}
    <style jsx>{`
      .offer-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 18px; }
      .admin-activation button:disabled { opacity: .58; cursor: not-allowed !important; }
      .admin-activation textarea { resize: vertical; }
    `}</style>
  </div>
}
