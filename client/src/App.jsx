import { useEffect, useState } from 'react'
import { api } from './api'
import { useMatchSocket } from './hooks/useMatchSocket'
import { AuthModal } from './components/AuthModal'
import { Scoreboard } from './components/Scoreboard'
import { BallFeed } from './components/BallFeed'
import { PredictionsPanel } from './components/PredictionsPanel'
import { ChatPanel } from './components/ChatPanel'
import { AskPanel } from './components/AskPanel'

const TOKEN_KEY = 'krikbuzz_token'

const TABS = [
  { id: 'feed', label: 'Live Feed' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Fan Chat' },
  { id: 'ask', label: 'Ask AI' },
]

export default function App() {
  const [matchId] = useState('demo')
  const [reloadKey, setReloadKey] = useState(0)
  const [activeTab, setActiveTab] = useState('feed')
  const [token, setToken] = useState(() => window.localStorage.getItem(TOKEN_KEY) || '')
  const [user, setUser] = useState(null)
  const [authModal, setAuthModal] = useState({ open: false, mode: 'login' })
  const [simulating, setSimulating] = useState(false)
  const [simError, setSimError] = useState(null)
  const [alertsEnabled, setAlertsEnabled] = useState(
    () => typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission === 'granted'
  )

  const {
    match,
    scoreboard,
    balls,
    chatMessages,
    leaderboard,
    previousLeaderboard,
    previousCycle,
    cycleResetVersion,
    inningsSummary,
    wicketAlert,
    clearWicketAlert,
    usingCache,
    connectionState,
    loading,
    error,
  } = useMatchSocket(matchId, reloadKey)

  useEffect(() => {
    if (!wicketAlert) return undefined
    const timer = window.setTimeout(clearWicketAlert, 5500)
    return () => window.clearTimeout(timer)
  }, [wicketAlert, clearWicketAlert])

  const handleEnableAlerts = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return
    if (window.Notification.permission === 'granted') {
      setAlertsEnabled(true)
      return
    }
    const perm = await window.Notification.requestPermission()
    setAlertsEnabled(perm === 'granted')
  }

  // Restore user session from saved JWT on load
  useEffect(() => {
    if (!token) return undefined
    let active = true
    api
      .me(token)
      .then((data) => {
        if (active) setUser(data.user)
      })
      .catch(() => {
        if (active) {
          window.localStorage.removeItem(TOKEN_KEY)
          setToken('')
          setUser(null)
        }
      })
    return () => {
      active = false
    }
  }, [token])

  const handleAuth = (newToken, newUser) => {
    window.localStorage.setItem(TOKEN_KEY, newToken)
    setToken(newToken)
    setUser(newUser)
  }

  const handleLogout = () => {
    window.localStorage.removeItem(TOKEN_KEY)
    setToken('')
    setUser(null)
  }

  const handleSimulate = async () => {
    if (!token || simulating) return
    setSimulating(true)
    setSimError(null)
    try {
      await api.simulateBall(matchId, token)
    } catch (err) {
      setSimError(err.message || 'Failed to simulate ball')
    } finally {
      setSimulating(false)
    }
  }

  const handleTabKeyDown = (e, idx) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      setActiveTab(TABS[(idx + 1) % TABS.length].id)
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setActiveTab(TABS[(idx - 1 + TABS.length) % TABS.length].id)
    }
  }

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        Skip to match content
      </a>

      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              KB
            </div>
            <div>
              <div className="brand-name">Krikbuzz Live</div>
              <div className="brand-sub">Realtime Match Centre</div>
            </div>
          </div>

          <div className="header-actions">
            {user ? (
              <>
                <div className="user-pill">
                  <span className="user-avatar" aria-hidden="true">
                    {(user.name || '?')[0].toUpperCase()}
                  </span>
                  <span className="user-name-text">{user.name}</span>
                  {user.role === 'admin' && <span className="role-badge">Admin</span>}
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleLogout}>
                  Log out
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setAuthModal({ open: true, mode: 'login' })}
                >
                  Log in
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setAuthModal({ open: true, mode: 'signup' })}
                >
                  Sign up
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <main id="main-content" className="main-content">
        {error && (
          <div className="alert error" role="alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
            <span>{error}</span>
            <button type="button" className="btn btn-sm" onClick={() => setReloadKey((k) => k + 1)}>
              Retry
            </button>
          </div>
        )}

        {wicketAlert && (
          <div className="alert wicket-toast" role="status" aria-live="assertive">
            <span>{wicketAlert.text}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={clearWicketAlert} aria-label="Dismiss wicket alert">
              ✕
            </button>
          </div>
        )}

        {usingCache && (
          <div className="alert warn" role="status">
            Offline — showing your last cached scorecard. Live updates will resume automatically when back online.
          </div>
        )}

        {simError && (
          <div className="alert error" role="alert">
            {simError}
          </div>
        )}

        <Scoreboard
          match={match}
          scoreboard={scoreboard}
          balls={balls}
          connectionState={connectionState}
          isAdmin={user?.role === 'admin'}
          onSimulate={handleSimulate}
          simulating={simulating}
          alertsEnabled={alertsEnabled}
          onEnableAlerts={typeof window !== 'undefined' && 'Notification' in window ? handleEnableAlerts : null}
        />

        {inningsSummary && Array.isArray(inningsSummary.highlights) && (
          <section className="card" aria-label="Innings summary">
            <div className="panel-heading" style={{ marginBottom: 8 }}>
              <div>
                <h2>
                  Innings {inningsSummary.innings} Summary — {inningsSummary.team} {inningsSummary.runs}/{inningsSummary.wickets} ({inningsSummary.overs} ov)
                </h2>
                <p className="panel-sub">3 grounded highlights</p>
              </div>
              <span className={`source-tag ${inningsSummary.source === 'llm' ? 'llm' : 'deterministic'}`}>
                {inningsSummary.source === 'llm' ? 'AI · Grounded' : 'Verified summary'}
              </span>
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.55, fontSize: '0.88rem' }}>
              {inningsSummary.highlights.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          </section>
        )}

        <div className="tabs-bar" role="tablist" aria-label="Match centre sections">
          {TABS.map((tab, idx) => (
            <button
              key={tab.id}
              id={`tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={`panel-${tab.id}`}
              tabIndex={activeTab === tab.id ? 0 : -1}
              className="tab-btn"
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="card" style={{ minHeight: 360 }} aria-busy="true" aria-label="Loading match centre">
            <div className="skeleton" style={{ marginBottom: 10 }} />
            <div className="skeleton" style={{ marginBottom: 10 }} />
            <div className="skeleton" style={{ marginBottom: 10 }} />
            <div className="skeleton" />
          </div>
        ) : (
          <>
            <section
              id="panel-feed"
              role="tabpanel"
              aria-labelledby="tab-feed"
              hidden={activeTab !== 'feed'}
            >
              {activeTab === 'feed' && <BallFeed balls={balls} scoreboard={scoreboard} />}
            </section>

            <section
              id="panel-predict"
              role="tabpanel"
              aria-labelledby="tab-predict"
              hidden={activeTab !== 'predict'}
            >
              {activeTab === 'predict' && (
                <PredictionsPanel
                  matchId={matchId}
                  match={match}
                  scoreboard={scoreboard}
                  leaderboard={leaderboard}
                  previousLeaderboard={previousLeaderboard}
                  previousCycle={previousCycle}
                  cycleResetVersion={cycleResetVersion}
                  token={token}
                  user={user}
                  onRequireAuth={() => setAuthModal({ open: true, mode: 'login' })}
                />
              )}
            </section>

            <section
              id="panel-chat"
              role="tabpanel"
              aria-labelledby="tab-chat"
              hidden={activeTab !== 'chat'}
            >
              {activeTab === 'chat' && (
                <ChatPanel
                  matchId={matchId}
                  messages={chatMessages}
                  token={token}
                  user={user}
                  onRequireAuth={() => setAuthModal({ open: true, mode: 'login' })}
                />
              )}
            </section>

            <section
              id="panel-ask"
              role="tabpanel"
              aria-labelledby="tab-ask"
              hidden={activeTab !== 'ask'}
            >
              {activeTab === 'ask' && <AskPanel matchId={matchId} />}
            </section>
          </>
        )}
      </main>

      <footer className="footer">
        Krikbuzz Live · Real-time cricket match centre with AI commentary, predictions &amp; grounded Q&amp;A
      </footer>

      <AuthModal
        key={`${authModal.open}-${authModal.mode}`}
        open={authModal.open}
        initialMode={authModal.mode}
        onClose={() => setAuthModal((prev) => ({ ...prev, open: false }))}
        onAuth={handleAuth}
      />
    </div>
  )
}
