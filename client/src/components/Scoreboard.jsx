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
  alertsEnabled,
  onEnableAlerts,
}) {
  if (!match || !scoreboard) {
    return (
      <section className="scoreboard-card" aria-label="Loading scoreboard">
        <div className="skeleton" style={{ height: 186 }} />
      </section>
    )
  }

  const label = CONNECTION_LABELS[connectionState] || 'Live'
  const firstInningsDone = scoreboard.innings === 2
  const cycleStartSeq = Number(scoreboard.cycleStartSeq ?? match.cycleStartSeq ?? 0)
  const matchBallCount = Math.max(0, Number(scoreboard.lastSeq || 0) - cycleStartSeq)

  // Group deliveries for the latest over in the current innings so all 6 legal balls
  // (including ball 6 when the scoreboard reads N.0) are always clearly visible on the board.
  const activeInningsBalls = balls.filter((b) => Number(b.innings) === Number(scoreboard.innings))
  const latestOverNum = activeInningsBalls.reduce((max, b) => Math.max(max, Number(b.over) || 0), 0)
  const currentOverBalls = latestOverNum > 0
    ? activeInningsBalls.filter((b) => Number(b.over) === latestOverNum)
    : []
  const legalInLatestOver = currentOverBalls.filter((b) => b.isLegal).length
  const remainingSlots = latestOverNum > 0 ? Math.max(0, 6 - legalInLatestOver) : 6
  const overLabelText = latestOverNum > 0
    ? `Over ${latestOverNum} (${Math.min(6, legalInLatestOver)}/6):`
    : 'This over:'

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
          {onEnableAlerts && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onEnableAlerts}
              aria-pressed={alertsEnabled}
              title={alertsEnabled ? 'Wicket push notifications enabled' : 'Enable browser wicket notifications'}
            >
              {alertsEnabled ? '🔔 Alerts On' : '🔕 Alerts'}
            </button>
          )}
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
              {scoreboard.legalBalls > 0 && scoreboard.ballsInCurrentOver === 0
                ? ' · 6/6 balls'
                : ''}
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
          {firstInningsDone && scoreboard.requiredRunRate !== null && (
            <div className="metric">
              <div className="metric-label">RRR</div>
              <div className="metric-value">{Number(scoreboard.requiredRunRate).toFixed(2)}</div>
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

      {firstInningsDone && scoreboard.runsNeeded !== null && scoreboard.runsNeeded > 0 && (
        <p className="chase-line">
          {scoreboard.battingTeam} need <strong>{scoreboard.runsNeeded}</strong> runs from{' '}
          <strong>{scoreboard.ballsRemaining}</strong> balls to win
        </p>
      )}

      {(scoreboard.striker || scoreboard.currentBowler || scoreboard.lastWicket) && (
        <div className="match-info-strip">
          {scoreboard.striker && (
            <span>
              <strong className="info-tag">BAT</strong> {scoreboard.striker.name}* {scoreboard.striker.runs}({scoreboard.striker.balls})
              {scoreboard.nonStriker ? ` · ${scoreboard.nonStriker.name} ${scoreboard.nonStriker.runs}(${scoreboard.nonStriker.balls})` : ''}
            </span>
          )}
          {scoreboard.currentBowler && (
            <span>
              <strong className="info-tag">BOWL</strong> {scoreboard.currentBowler}
            </span>
          )}
          {scoreboard.lastWicket && (
            <span>
              <strong className="info-tag wicket-tag">LAST WKT</strong> {scoreboard.lastWicket.batter} ({scoreboard.lastWicket.over})
            </span>
          )}
        </div>
      )}

      <div className="recent-strip">
        <div className="recent-balls" aria-label={overLabelText}>
          <span className="recent-label">{overLabelText}</span>
          {currentOverBalls.length === 0 ? (
            <span className="panel-sub">Waiting for first ball…</span>
          ) : (
            <>
              {currentOverBalls.map((ball) => {
                const info = getBallChipInfo(ball)
                const overLabel = formatBallOverLabel(ball)
                return (
                  <span
                    key={ball.seq}
                    className={`ball-chip ${info.cls}`}
                    title={`Ball ${overLabel} — ${info.desc}`}
                    aria-label={`Ball ${overLabel}: ${info.desc}`}
                  >
                    {info.label}
                  </span>
                )
              })}
              {Array.from({ length: remainingSlots }, (_, idx) => (
                <span
                  key={`slot-${latestOverNum}-${idx}`}
                  className="ball-chip empty"
                  aria-hidden="true"
                />
              ))}
            </>
          )}
        </div>
        <span className="panel-sub" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {matchBallCount > 0 ? `Match ball ${matchBallCount} · ` : ''}Seq #{scoreboard.lastSeq || 0}
        </span>
      </div>
    </section>
  )
}
