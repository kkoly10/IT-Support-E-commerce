'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { createClient } from '../../lib/supabase/client'
import BrandMark from '../components/BrandMark'

// Module-scoped so the supabase reference is stable across renders. When it
// was instantiated in the component body and listed as a useEffect dep, the
// effect re-ran every render and re-fetched the profile in a loop.
const supabase = createClient()

const SUPPORT_NAV = [
  { label: 'Atlas & Support', href: '/portal/atlas', icon: '🧠' },
  { label: 'Support Requests', href: '/portal/tickets', icon: '🎫' },
  { label: 'Computers', href: '/portal/computers', icon: '💻' },
]

const ACTIVE_NAV = [
  { label: 'Dashboard', href: '/portal/dashboard', icon: '📊' },
  ...SUPPORT_NAV,
  { label: 'Services', href: '/portal/services', icon: '🧩' },
  { label: 'Offer & Activation', href: '/portal/activation', icon: '✅' },
  { label: 'Website Monitoring', href: '/portal/health', icon: '🛡️' },
  { label: 'Training', href: '/portal/training', icon: '🎓' },
  { label: 'Documents', href: '/portal/documents', icon: '📄' },
  { label: 'Contacts', href: '/portal/contacts', icon: '👥' },
  { label: 'Access', href: '/portal/access', icon: '🔐' },
  { label: 'Launch Pack', href: '/portal/launch', icon: '🚀' },
  { label: 'Agreement Library', href: '/portal/agreements', icon: '✍️' },
  { label: 'Billing', href: '/portal/billing', icon: '💳' },
  { label: 'Settings', href: '/portal/settings', icon: '⚙️' },
]

const BREADCRUMB_LABELS = {
  portal: 'Client Portal',
  tickets: 'Support Requests',
  computers: 'Computers',
  dashboard: 'Overview',
  services: 'Services',
  activation: 'Offer & Activation',
  onboarding: 'Getting Started',
  health: 'Website Monitoring',
  atlas: 'Atlas & Support',
  training: 'Training',
  documents: 'Documents',
  contacts: 'Contacts',
  access: 'Access',
  launch: 'Launch Pack',
  agreements: 'Agreement Library',
  billing: 'Billing',
  settings: 'Settings',
  new: 'New Request',
}

function buildNav(org) {
  const clientStatus = org?.client_status || 'lead'

  if (clientStatus === 'lead') {
    return [
      { label: 'Overview', href: '/portal/dashboard', icon: '🏠' },
      ...SUPPORT_NAV,
      { label: 'Services', href: '/portal/services', icon: '🧩' },
      { label: 'Offer & Activation', href: '/portal/activation', icon: '✅' },
      { label: 'Getting Started', href: '/portal/onboarding', icon: '🧭' },
      { label: 'Company Details', href: '/portal/settings', icon: '🏢' },
    ]
  }

  if (clientStatus === 'onboarding') {
    return [
      { label: 'Overview', href: '/portal/dashboard', icon: '🏠' },
      ...SUPPORT_NAV,
      { label: 'Services', href: '/portal/services', icon: '🧩' },
      { label: 'Offer & Activation', href: '/portal/activation', icon: '✅' },
      { label: 'Getting Started', href: '/portal/onboarding', icon: '🧭' },
      { label: 'Agreement Library', href: '/portal/agreements', icon: '✍️' },
      { label: 'Contacts', href: '/portal/contacts', icon: '👥' },
      { label: 'Access', href: '/portal/access', icon: '🔐' },
      { label: 'Documents', href: '/portal/documents', icon: '📄' },
      { label: 'Billing', href: '/portal/billing', icon: '💳' },
      { label: 'Company Details', href: '/portal/settings', icon: '🏢' },
    ]
  }

  if (clientStatus === 'paused' || clientStatus === 'former') {
    return [
      { label: 'Dashboard', href: '/portal/dashboard', icon: '📊' },
      ...SUPPORT_NAV,
  { label: 'Services', href: '/portal/services', icon: '🧩' },
      { label: 'Documents', href: '/portal/documents', icon: '📄' },
      { label: 'Contacts', href: '/portal/contacts', icon: '👥' },
      { label: 'Access', href: '/portal/access', icon: '🔐' },
      { label: 'Launch Pack', href: '/portal/launch', icon: '🚀' },
      { label: 'Billing', href: '/portal/billing', icon: '💳' },
      { label: 'Settings', href: '/portal/settings', icon: '⚙️' },
    ]
  }

  return org?.support_ready === true ? ACTIVE_NAV : [
    ...ACTIVE_NAV.slice(0, 6),
    { label: 'Support Setup', href: '/portal/onboarding', icon: '🧭' },
    ...ACTIVE_NAV.slice(6),
  ]
}

function formatLabel(value) {
  if (!value) return ''
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function breadcrumbLabel(segment) {
  if (!segment) return ''
  return BREADCRUMB_LABELS[segment] || formatLabel(segment.replace(/-/g, ' '))
}

function customerLifecycleLabel(status, hasServiceRequest = false) {
  if (status === 'lead') return hasServiceRequest ? 'Request under review' : 'Account created'
  if (status === 'onboarding') return 'Getting set up'
  if (status === 'active') return 'Account active'
  if (status === 'paused') return 'Support paused'
  if (status === 'former') return 'Past service'
  return 'Account created'
}

export default function PortalLayout({ children }) {
  const [profile, setProfile] = useState(null)
  const [org, setOrg] = useState(null)
  const [loading, setLoading] = useState(true)
  const [profileMissing, setProfileMissing] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)

  const router = useRouter()
  const pathname = usePathname()

  useEffect(() => {
    let cancelled = false
    async function loadProfile() {
      const {
        data: { user },
      } = await supabase.auth.getUser()

      if (!user) {
        router.push('/login')
        return
      }

      // maybeSingle so a missing profile row resolves to null instead of a
      // PGRST116 "0 rows" error. An authenticated user with no profile means
      // signup never finished server-side (no /api/signup/complete run); show a
      // recovery screen rather than letting every child page render the raw
      // "Cannot coerce the result to a single JSON object" error.
      const { data: profileData } = await supabase
        .from('profiles')
        .select('*, organizations(*)')
        .eq('id', user.id)
        .maybeSingle()

      if (cancelled) return
      if (profileData) {
        setProfile(profileData)
        setOrg(profileData.organizations)
        setProfileMissing(false)
      } else {
        setProfileMissing(true)
      }

      setLoading(false)
    }

    const refreshWorkspace = () => { loadProfile() }
    loadProfile()
    window.addEventListener('kocre:workspace-updated', refreshWorkspace)
    return () => {
      cancelled = true
      window.removeEventListener('kocre:workspace-updated', refreshWorkspace)
    }
  }, [router])

  const navItems = useMemo(() => buildNav(org), [org])
  const hasServiceRequest = Boolean(org?.discovery_profile?.service_selection || org?.discovery_profile?.desired_goals)

  const handleLogout = async () => {
    await supabase.auth.signOut()
    router.push('/')
    router.refresh()
  }

  if (loading) {
    return (
      <div className="portal-loading">
        <div className="portal-loading-spinner"></div>
        <p>Loading Client Portal...</p>
      </div>
    )
  }

  // Authenticated, but no profile/organization is linked to this account.
  // Render a clear recovery path instead of the (broken) portal shell.
  if (profileMissing) {
    return (
      <div className="portal-loading" style={{ textAlign: 'center', padding: '0 24px' }}>
        <h1 style={{ fontSize: '1.3rem', marginBottom: 10 }}>Let’s finish setting up your account</h1>
        <p style={{ maxWidth: 460, color: 'var(--ink-muted)', marginBottom: 20 }}>
          Your sign-in worked, but we couldn’t find a company profile linked to this
          account yet. This usually means onboarding wasn’t completed. Finish signup
          or contact us and we’ll get you set up.
        </p>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
          <Link href="/signup" className="dashboard-new-ticket">Finish signup</Link>
          <a href="mailto:hello@kocreit.com" className="auth-back">Contact support</a>
        </div>
        <button onClick={handleLogout} className="auth-back" style={{ marginTop: 18 }}>
          Sign out
        </button>
      </div>
    )
  }

  return (
    <div className="portal-wrapper">
      <aside id="portal-navigation" className={`portal-sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="sidebar-header">
          <Link href="/" className="sidebar-logo">
            <div className="logo-mark" style={{ width: 32, height: 32, borderRadius: 8 }}>
              <BrandMark />
            </div>
            <span>Kocre IT Services</span>
          </Link>
          <button aria-label="Close navigation" className="sidebar-close" onClick={() => setSidebarOpen(false)}>
            ✕
          </button>
        </div>

        {org && (
          <div className="sidebar-org">
            <div className="sidebar-org-name">{org.name}</div>
            <div className="sidebar-org-plan">
              {(org.plan === 'pending' || !org.plan
                ? hasServiceRequest ? 'Plan under review' : 'No service requested'
                : `${formatLabel(org.plan)} plan`)}
              {' · '}
              {customerLifecycleLabel(org.client_status, hasServiceRequest)}
            </div>
            {org.client_status === 'lead' ? (
              <div style={{ marginTop: 8 }}>
                <span style={{ fontSize: '0.7rem', padding: '3px 8px', borderRadius: 100, background: '#eef4ff', color: '#3538cd', fontWeight: 600 }}>
                  {hasServiceRequest ? 'Kocre review in progress' : 'Describe your goals'}
                </span>
              </div>
            ) : org.client_status === 'onboarding' || (org.client_status === 'active' && org.support_ready !== true) ? (
              <div style={{ marginTop: 8 }}>
                <span style={{ fontSize: '0.7rem', padding: '3px 8px', borderRadius: 100, background: '#ecfdf3', color: '#067647', fontWeight: 600 }}>
                  Remote support setup pending
                </span>
              </div>
            ) : org.client_status === 'active' && org.support_ready === true ? <div style={{ marginTop: 8, fontSize: '.72rem', color: '#067647' }}>Support setup verified</div> : null}
            {org.is_internal_test === true && <div style={{ marginTop: 8, fontSize: '.72rem', color: '#92400e', background: '#fffbeb', padding: '6px 8px', borderRadius: 8 }}>Internal test — no billing</div>}
          </div>
        )}

        <nav className="sidebar-nav">
          {navItems.map((item) => {
            const isActive = pathname === item.href || pathname.startsWith(item.href + '/')

            return (
              <Link
                key={item.href + item.label}
                href={item.href}
                className={`sidebar-link ${isActive ? 'active' : ''}`}
                onClick={() => setSidebarOpen(false)}
              >
                <span className="sidebar-link-icon">{item.icon}</span>
                {item.label}
              </Link>
            )
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-user">
            <div className="sidebar-avatar">{profile?.full_name?.charAt(0)?.toUpperCase() || '?'}</div>
            <div>
              <div className="sidebar-user-name">{profile?.full_name || 'Client User'}</div>
              <div className="sidebar-user-email">{profile?.email}</div>
            </div>
          </div>
          <button onClick={handleLogout} className="sidebar-logout">
            Sign Out
          </button>
        </div>
      </aside>

      {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)}></div>}

      <div className="portal-main">
        <header className="portal-topbar">
          <button aria-label="Open navigation" aria-expanded={sidebarOpen} aria-controls="portal-navigation" className="topbar-menu" onClick={() => setSidebarOpen(true)}>
            <span></span>
            <span></span>
            <span></span>
          </button>

          <div className="topbar-breadcrumb">
            {pathname
              .split('/')
              .filter(Boolean)
              .map((seg, i, arr) => (
                <span key={i}>
                  {i > 0 && <span className="topbar-sep">/</span>}
                  <span className={i === arr.length - 1 ? 'topbar-current' : ''}>
                    {breadcrumbLabel(seg)}
                  </span>
                </span>
              ))}
          </div>
        </header>

        <main className="portal-content">{children}</main>
      </div>
    </div>
  )
}
