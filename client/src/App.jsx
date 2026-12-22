import { useCallback, useEffect, useState } from 'react'
import { api } from './api'
import { MatchDashboard } from './components/MatchDashboard'
import { AuthPage } from './pages/AuthPage'

const TOKEN_KEY = 'krikbuzz_token'

function normalizePath(raw) {
  if (raw === '/login' || raw === '/signup') return raw
  return '/'
}

export default function App() {
  const [pathname, setPathname] = useState(() => normalizePath(window.location.pathname))
  const [token, setToken] = useState(() => window.localStorage.getItem(TOKEN_KEY) || '')
  const [user, setUser] = useState(null)
  const [checkingAuth, setCheckingAuth] = useState(() => Boolean(window.localStorage.getItem(TOKEN_KEY)))
  const [authCheckError, setAuthCheckError] = useState(null)
  const [authRetryKey, setAuthRetryKey] = useState(0)

  const navigate = useCallback((to, { replace = false } = {}) => {
    const target = normalizePath(to)
    if (window.location.pathname !== target) {
      if (replace) {
        window.history.replaceState({}, '', target)
      } else {
        window.history.pushState({}, '', target)
      }
    }
    setPathname(target)
  }, [])

  // Keep pathname synced with browser back/forward buttons
  useEffect(() => {
    const onPopState = () => {
      setPathname(normalizePath(window.location.pathname))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Verify saved JWT on load. Clear token ONLY on HTTP 401; preserve it on network/server errors.
  useEffect(() => {
    if (!token) {
      return undefined
    }
    if (user) {
      return undefined
    }

    let active = true
    api
      .me(token)
      .then((data) => {
        if (!active) return
        setUser(data.user)
        setAuthCheckError(null)
      })
      .catch((err) => {
        if (!active) return
        if (err && err.status === 401) {
          window.localStorage.removeItem(TOKEN_KEY)
          setToken('')
          setUser(null)
          setAuthCheckError(null)
        } else {
          setAuthCheckError(err?.message || "Can't reach the server to verify your session.")
        }
      })
      .finally(() => {
        if (active) setCheckingAuth(false)
      })

    return () => {
      active = false
    }
  }, [token, user, authRetryKey])

  // Derive the effective route during render so redirects never trigger cascading setState.
  const effectivePath = checkingAuth
    ? pathname
    : user
      ? '/'
      : token && authCheckError
        ? pathname
        : pathname === '/signup'
          ? '/signup'
          : '/login'

  // Sync only the external browser URL when auth redirects occur.
  useEffect(() => {
    if (checkingAuth) return
    if (window.location.pathname !== effectivePath) {
      window.history.replaceState({}, '', effectivePath)
    }
  }, [checkingAuth, effectivePath])

  const handleAuth = useCallback(
    (newToken, newUser) => {
      window.localStorage.setItem(TOKEN_KEY, newToken)
      setToken(newToken)
      setUser(newUser)
      setAuthCheckError(null)
      setCheckingAuth(false)
      navigate('/', { replace: true })
    },
    [navigate]
  )

  const handleLogout = useCallback(() => {
    window.localStorage.removeItem(TOKEN_KEY)
    setToken('')
    setUser(null)
    setAuthCheckError(null)
    setCheckingAuth(false)
    navigate('/login', { replace: true })
  }, [navigate])

  const handleRetryAuthCheck = () => {
    setAuthCheckError(null)
    setCheckingAuth(true)
    setAuthRetryKey((k) => k + 1)
  }

  // While verifying a saved token, show a full-page loader (no dashboard or WebSocket yet).
  if (checkingAuth) {
    return (
      <div className="auth-page">
        <div className="auth-loader" role="status" aria-live="polite">
          <div className="brand-mark" aria-hidden="true">
            KB
          </div>
          <div className="spinner" aria-hidden="true" />
          <p className="panel-sub">Checking your session…</p>
        </div>
      </div>
    )
  }

  // Network/5xx error while verifying a saved token: keep the token and offer retry.
  if (!user && token && authCheckError) {
    return (
      <div className="auth-page">
        <div className="auth-page-card">
          <div className="auth-brand">
            <div className="brand-mark" aria-hidden="true">
              KB
            </div>
            <div>
              <div className="brand-name">Krikbuzz Live</div>
              <div className="brand-sub">Realtime Match Centre</div>
            </div>
          </div>
          <div className="alert error" role="alert">
            {authCheckError}
          </div>
          <p className="panel-sub" style={{ marginBottom: 14 }}>
            Your saved session was kept safe. Please try again when the server is reachable.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button type="button" className="btn btn-primary" onClick={handleRetryAuthCheck}>
              Retry
            </button>
            <button type="button" className="btn btn-ghost" onClick={handleLogout}>
              Log out and sign in again
            </button>
          </div>
        </div>
      </div>
    )
  }

  // Logged-out users: only render /login or /signup (never mount MatchDashboard or open WS).
  if (!user) {
    const mode = effectivePath === '/signup' ? 'signup' : 'login'
    return <AuthPage mode={mode} onAuth={handleAuth} onNavigate={navigate} />
  }

  // Logged-in users on "/": render the full live match dashboard.
  return (
    <MatchDashboard
      matchId="demo"
      token={token}
      user={user}
      onLogout={handleLogout}
      onRequireAuth={handleLogout}
    />
  )
}
