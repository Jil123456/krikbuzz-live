import { formatBallOverLabel, getBallChipInfo } from '../utils/ballChip'

const CONNECTION_LABELS = {
  live: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
}

export function Scoreboard({
  match,
  scoreboard,
  balls,
  connectionState,
  isAdmin,
  onSimulate,
  simulating,
}) {
  if (!match || !scoreboard) {
    return (
      <section className="scoreboard-card" aria-label="Loading scoreboard">
        <div className="skeleton" style={{ height: 96 }} />
      </section>
    )
  }

  const recentBalls = balls.slice(-8)
  const label = CONNECTION_LABELS[connectionState] || 'Live'
  const firstInningsDone = scoreboard.innings === 2

  return (
    <section className="scoreboard-card" aria-label="Live scoreboard">
      <div className="scoreboard-top">
        <h1 className="match-title">
          {match.title} · Innings {scoreboard.innings}
        </h1>
        <div className="status-group">
          <span className={`conn-pill ${connectionState}`} role="status" aria-live="polite">
            <span className="pulse-dot" aria-hidden="true" />
            {label}
          </span>
          {isAdmin && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onSimulate}
              disabled={simulating}
            >
              {simulating ? 'Bowling…' : '+ Simulate Ball'}
            </button>
          )}
        </div>
      </div>

      <div className="score-hero">
        <div>
          <div className="score-team">
            {scoreboard.battingTeam} vs {scoreboard.bowlingTeam}
          </div>
          <div aria-live="polite" aria-atomic="true">
            <span className="score-figure">
              {scoreboard.runs}/{scoreboard.wickets}
            </span>
            <span className="score-overs">
              ({scoreboard.overs} / {scoreboard.oversLimit} ov)
            </span>
          </div>
        </div>

        <div className="score-metrics">
          <div className="metric">
            <div className="metric-label">CRR</div>
            <div className="metric-value">{Number(scoreboard.runRate || 0).toFixed(2)}</div>
          </div>
          <div className="metric">
            <div className="metric-label">Extras</div>
            <div className="metric-value">{scoreboard.extras}</div>
          </div>
          {firstInningsDone && scoreboard.target !== null && (
            <div className="metric">
              <div className="metric-label">Target</div>
              <div className="metric-value">{scoreboard.target}</div>
            </div>
          )}
          {firstInningsDone && scoreboard.innings1 && (
            <div className="metric">
              <div className="metric-label">{scoreboard.innings1.team} 1st</div>
              <div className="metric-value">
                {scoreboard.innings1.runs}/{scoreboard.innings1.wickets}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="recent-strip">
        <div className="recent-balls" aria-label="Recent deliveries">
          <span className="recent-label">Recent:</span>
          {recentBalls.length === 0 ? (
            <span className="panel-sub">Waiting for first ball…</span>
          ) : (
            recentBalls.map((ball) => {
              const info = getBallChipInfo(ball)
              const overLabel = formatBallOverLabel(ball)
              return (
                <span
                  key={ball.seq}
                  className={`ball-chip ${info.cls}`}
                  title={`Over ${overLabel} — ${info.desc}`}
                  aria-label={`Over ${overLabel}: ${info.desc}`}
                >
                  {info.label}
                </span>
              )
            })
          )}
        </div>
        <span className="panel-sub" style={{ fontVariantNumeric: 'tabular-nums' }}>
          Seq #{scoreboard.lastSeq || 0}
        </span>
      </div>
    </section>
  )
}
