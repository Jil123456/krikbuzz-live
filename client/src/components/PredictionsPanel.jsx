import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'

const BUCKETS = [
  { value: '0-5', hint: 'Quiet over' },
  { value: '6-10', hint: 'Steady over' },
  { value: '11+', hint: 'Big over' },
]

export function PredictionsPanel({ matchId, match, scoreboard, leaderboard, token, user, onRequireAuth }) {
  const [selectedBucket, setSelectedBucket] = useState('6-10')
  const [myPredictions, setMyPredictions] = useState([])
  const [targetOver, setTargetOver] = useState(1)
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState(null)

  const currentInnings = scoreboard?.innings || 1
  const oversLimit = match?.oversLimit || 20
  const legalBalls = scoreboard?.legalBalls || 0
  // Next over that hasn't started yet (locked as soon as ball 1 of an over is bowled)
  const firstOpenOver = Math.min(oversLimit, legalBalls === 0 ? 1 : Math.floor(legalBalls / 6) + 2)
  const effectiveTargetOver = Math.min(Math.max(targetOver, firstOpenOver), oversLimit)

  const refreshMine = useCallback(async () => {
    if (!token) return
    try {
      const data = await api.getMyPredictions(matchId, token)
      setMyPredictions(Array.isArray(data.predictions) ? data.predictions : [])
    } catch {
      // keep existing list
    }
  }, [matchId, token])

  useEffect(() => {
    if (!token) return undefined
    let active = true
    api
      .getMyPredictions(matchId, token)
      .then((data) => {
        if (active) setMyPredictions(Array.isArray(data.predictions) ? data.predictions : [])
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [matchId, token, leaderboard])

  const visiblePredictions = token ? myPredictions : []
  const alreadyPredicted = visiblePredictions.some(
    (p) => p.innings === currentInnings && p.over === effectiveTargetOver
  )

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!token) {
      onRequireAuth()
      return
    }
    setSubmitting(true)
    setFeedback(null)
    try {
      await api.submitPrediction(
        matchId,
        { innings: currentInnings, over: effectiveTargetOver, bucket: selectedBucket },
        token
      )
      setFeedback({ type: 'success', text: `Locked in "${selectedBucket}" for innings ${currentInnings}, over ${effectiveTargetOver}!` })
      await refreshMine()
    } catch (err) {
      setFeedback({ type: 'error', text: err.message || 'Could not submit prediction' })
    } finally {
      setSubmitting(false)
    }
  }

  const openOvers = []
  for (let o = firstOpenOver; o <= oversLimit; o++) openOvers.push(o)

  return (
    <div className="grid-2">
      <div className="card">
        <div className="panel-heading">
          <div>
            <h2>Predict runs in an over</h2>
            <p className="panel-sub">10 pts exact · 3 pts adjacent · Locked once the over starts</p>
          </div>
        </div>

        {feedback && (
          <div className={`alert ${feedback.type}`} role="alert">
            {feedback.text}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <div className="field-row">
            <label htmlFor="pred-over-select" className="panel-sub">
              Target over (Innings {currentInnings})
            </label>
            <select
              id="pred-over-select"
              className="select-input"
              value={effectiveTargetOver}
              onChange={(e) => setTargetOver(Number(e.target.value))}
              disabled={openOvers.length === 0}
            >
              {openOvers.map((o) => (
                <option key={o} value={o}>
                  Over {o}
                </option>
              ))}
            </select>
          </div>

          <div className="bucket-grid" role="radiogroup" aria-label="Runs bucket">
            {BUCKETS.map((b) => {
              const selected = selectedBucket === b.value
              return (
                <button
                  key={b.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`bucket-btn ${selected ? 'selected' : ''}`}
                  onClick={() => setSelectedBucket(b.value)}
                >
                  <span className="bucket-range">{b.value}</span>
                  <span className="bucket-hint">{b.hint}</span>
                </button>
              )
            })}
          </div>

          {user ? (
            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: '100%' }}
              disabled={submitting || alreadyPredicted || openOvers.length === 0}
            >
              {alreadyPredicted
                ? `Already predicted Over ${effectiveTargetOver}`
                : submitting
                  ? 'Submitting…'
                  : `Lock "${selectedBucket}" for Over ${effectiveTargetOver}`}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" style={{ width: '100%' }} onClick={onRequireAuth}>
              Log in to predict
            </button>
          )}
        </form>

        {user && (
          <div style={{ marginTop: 18 }}>
            <h3 style={{ margin: 0, fontSize: '0.86rem', color: 'var(--text-muted)' }}>
              Your predictions
            </h3>
            {visiblePredictions.length === 0 ? (
              <p className="panel-sub" style={{ marginTop: 6 }}>
                You haven&apos;t made any predictions for this match yet.
              </p>
            ) : (
              <ul className="pred-list">
                {visiblePredictions.map((p) => {
                  let badgeCls = 'pending'
                  let badgeText = 'Pending'
                  if (p.pointsAwarded === 10) {
                    badgeCls = 'win'
                    badgeText = '+10 pts'
                  } else if (p.pointsAwarded === 3) {
                    badgeCls = 'near'
                    badgeText = '+3 pts'
                  } else if (p.pointsAwarded === 0) {
                    badgeCls = 'miss'
                    badgeText = '0 pts'
                  }
                  return (
                    <li key={p.id} className="pred-row">
                      <span>
                        Inn {p.innings} · Over {p.over} — <strong>{p.bucket}</strong>
                      </span>
                      <span className={`pts-badge ${badgeCls}`}>{badgeText}</span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <div className="panel-heading">
          <div>
            <h2>Live leaderboard</h2>
            <p className="panel-sub">Updates automatically after every over</p>
          </div>
        </div>

        {leaderboard.length === 0 ? (
          <div className="empty-state">No predictions yet. Be the first on the board!</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Fan</th>
                  <th className="num">Exact</th>
                  <th className="num">Pts</th>
                </tr>
              </thead>
              <tbody>
                {leaderboard.map((row) => (
                  <tr key={row.userId}>
                    <td>{row.rank}</td>
                    <td>
                      {row.name}
                      {user && user.id === row.userId && (
                        <span style={{ color: 'var(--emerald)', fontSize: '0.75rem' }}> (you)</span>
                      )}
                    </td>
                    <td className="num">{row.exactHits}</td>
                    <td className="num">
                      <strong>{row.totalPoints}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
