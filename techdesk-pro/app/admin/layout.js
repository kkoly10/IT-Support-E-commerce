'use client'

import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { createBrowserClient } from '@supabase/ssr'
import BrandMark from '../components/BrandMark'

const supabase = createBrowserClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
)

const NAV_ITEMS = [
  { label: 'Dashboard', href: '/admin/dashboard', icon: '📊' },
  { label: 'Ghost Operations', href: '/admin/ghost', icon: '👻' },
  { label: 'Support Requests', href: '/admin/tickets', icon: '🎫' },
  { label: 'Computers', href: '/admin/computers', icon: '💻' },
  { label: 'Knowledge Drafts', href: '/admin/kb', icon: '📚' },
  { label: 'Assessments', href: '/admin/assessments', icon: '📝' },
  { label: 'Sentinel AI', href: '/admin/sentinel', icon: '🛡️' },
  { label: 'Documents', href: '/admin/document', icon: '📄' },
  { label: 'Onboarding', href: '/admin/onboarding', icon: '🧭' },
  { label: 'Contacts', href: '/admin/contacts', icon: '👥' },
  { label: 'Access', href: '/admin/access', icon: '🔐' },
  { label: 'Launch Pack', href: '/admin/launch', icon: '🚀' },
  { label: 'Clients', href: '/admin/clients', icon: '👥' },
  { label: 'Client Activation', href: '/admin/activation', icon: '✅' },
  { label: 'Reports & CSAT', href: '/admin/reports', icon: '📈' },
  { label: 'Compliance', href: '/admin/compliance', icon: '📋' },
  { label: 'Training', href: '/admin/training', icon: '🎓' },
  { label: 'Settings', href: '/admin/settings', icon: '⚙️' },
]

export default function AdminLayout({ children }) {
  const router = useRouter()
  const pathname = usePathname()

  const [profile, setProfile] = useState(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [isMobile, setIsMobile] = useState(false)
  const toggleRef = useRef(null)
  const sidebarRef = useRef(null)
  const closeRef = useRef(null)

  function closeNavigation() {
    setSidebarOpen(false)
    toggleRef.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    const query = window.matchMedia('(max-width: 768px)')
    function updateViewport() {
      setIsMobile(query.matches)
      if (!query.matches) setSidebarOpen(false)
    }
    updateViewport()
    query.addEventListener('change', updateViewport)
    return () => query.removeEventListener('change', updateViewport)
  }, [])

  useEffect(() => { setSidebarOpen(false) }, [pathname])

  useEffect(() => {
    if (!isMobile || !sidebarOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeRef.current?.focus({ preventScroll: true })
    function handleKey(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeNavigation()
      }
      if (event.key !== 'Tab') return
      const controls = Array.from(sidebarRef.current?.querySelectorAll('a[href],button:not([disabled]),[tabindex="0"]') || [])
        .filter(element => element.getClientRects().length > 0)
      const first = controls[0], last = controls.at(-1)
      if (!first) return
      if (event.shiftKey && (document.activeElement === first || !sidebarRef.current?.contains(document.activeElement))) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !sidebarRef.current?.contains(document.activeElement))) {
        event.preventDefault(); first.focus()
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKey)
    }
  }, [isMobile, sidebarOpen])

  useEffect(() => {
    async function loadProfile() {
      const {
        data: { user },
      } = await supabase.auth.getUser()

      if (!user) return

      const { data } = await supabase
        .from('profiles')
        .select('full_name, email, role')
        .eq('id', user.id)
        .maybeSingle()

      if (data) setProfile(data)
    }

    loadProfile()
  }, [])

  const handleLogout = async () => {
    setSidebarOpen(false)
    await supabase.auth.signOut()
    router.push('/login')
  }

  return (
    <div className="admin-layout">
      <div className="admin-mobile-header">
        <button ref={toggleRef} type="button" className="admin-mobile-toggle" aria-label="Open admin navigation" aria-expanded={sidebarOpen} aria-controls="admin-navigation" onClick={() => setSidebarOpen(true)}>
          <span aria-hidden="true" />
          <span aria-hidden="true" />
          <span aria-hidden="true" />
        </button>
        <span className="admin-mobile-title">Kocre IT Admin</span>
      </div>

      {sidebarOpen && <button type="button" className="admin-sidebar-overlay" tabIndex={-1} aria-label="Close admin navigation backdrop" onClick={closeNavigation} />}

      <aside ref={sidebarRef} id="admin-navigation" className={`admin-sidebar ${sidebarOpen ? 'open' : ''}`} role={isMobile ? 'dialog' : undefined} aria-label="Admin navigation" aria-modal={isMobile && sidebarOpen ? true : undefined} aria-hidden={isMobile && !sidebarOpen ? true : undefined} inert={isMobile && !sidebarOpen ? true : undefined}>
        <div className="admin-sidebar-header">
          <a
            href="/"
            style={{
              textDecoration: 'none',
              color: 'inherit',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <div className="admin-logo-mark">
              <BrandMark reversed />
            </div>
            <div>
              <div className="admin-logo-text">Kocre IT Services</div>
              <div className="admin-logo-sub">Support Console</div>
            </div>
          </a>
          <button ref={closeRef} type="button" className="admin-sidebar-close" aria-label="Close admin navigation" onClick={closeNavigation}>✕</button>
        </div>

        <nav className="admin-nav" aria-label="Support console">
          {NAV_ITEMS.map((item) => (
            <a
              key={item.href}
              href={item.href}
              className={`admin-nav-item ${pathname.startsWith(item.href) ? 'active' : ''}`}
              aria-current={pathname === item.href || pathname.startsWith(item.href + '/') ? 'page' : undefined}
              onClick={closeNavigation}
            >
              <span className="admin-nav-icon" aria-hidden="true">{item.icon}</span>
              {item.label}
            </a>
          ))}
        </nav>

        <div className="admin-sidebar-divider" />

        <a
          href="/portal/dashboard"
          className="admin-nav-item"
          style={{ fontSize: '0.82rem', color: 'var(--ink-muted)' }}
          onClick={closeNavigation}
        >
          <span className="admin-nav-icon">↩️</span>
          Switch to Client Portal
        </a>

        <div className="admin-sidebar-footer">
          <div className="admin-user-info">
            <div className="admin-user-avatar">{profile?.full_name?.charAt(0) || 'A'}</div>
            <div className="admin-user-details">
              <div className="admin-user-name">{profile?.full_name || 'Admin'}</div>
              <div className="admin-user-role">Administrator</div>
            </div>
          </div>
          <button className="admin-logout-btn" onClick={handleLogout}>
            Log Out
          </button>
        </div>
      </aside>

      <main className="admin-main" inert={isMobile && sidebarOpen ? true : undefined}>{children}</main>
      <style jsx>{`
        .admin-sidebar {
          overflow-y: auto;
          overscroll-behavior: contain;
          transition: none;
        }
        .admin-sidebar-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-shrink: 0;
        }
        .admin-nav { flex: 1 0 auto; }
        .admin-sidebar-footer { flex-shrink: 0; }
        .admin-sidebar-close { display: none; }
        .admin-sidebar-overlay { border: 0; padding: 0; }
        @media (max-width: 768px) {
          .admin-mobile-header { display: flex; }
          .admin-mobile-toggle {
            width: 44px;
            height: 44px;
            padding: 12px 10px;
          }
          .admin-sidebar {
            width: min(300px, calc(100vw - 48px));
            transform: translateX(-100%);
            visibility: hidden;
            pointer-events: none;
          }
          .admin-sidebar.open {
            transform: translateX(0);
            visibility: visible;
            pointer-events: auto;
            transition: transform 0.18s ease;
          }
          .admin-sidebar-close {
            display: grid;
            place-items: center;
            flex-shrink: 0;
            width: 40px;
            height: 40px;
            background: transparent;
            border: 1px solid rgba(255, 255, 255, 0.25);
            border-radius: 7px;
            color: white;
            font-size: 1rem;
            cursor: pointer;
          }
          .admin-sidebar-overlay { display: block; }
          .admin-main { margin-left: 0; padding: 72px 16px 24px; }
        }
        @media (prefers-reduced-motion: reduce) {
          .admin-sidebar.open { transition: none; }
        }
      `}</style>
    </div>
  )
}
