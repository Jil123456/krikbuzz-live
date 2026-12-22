import { formatBallOverLabel, getBallChipInfo } from '../utils/ballChip'

function formatBallTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

export function BallFeed({ balls, scoreboard }) {
  const reversed = [...balls].reverse()
  const batters = scoreboard?.batters || []
  const bowlers = scoreboard?.bowlers || []
  const overBreakdown = scoreboard?.overBreakdown || []
  const maxOverRuns = Math.max(10, ...overBreakdown.map((o) => o.runs))
  const cycleStartSeq = Number(scoreboard?.cycleStartSeq ?? 0)

  return (
    <div className="card">
      <div className="panel-heading">
        <div>
          <h2>Ball-by-ball commentary</h2>
          <p className="panel-sub">Instant commentary · AI upgrades live without delaying balls</p>
        </div>
        <span className="panel-sub">{balls.length} balls loaded</span>
      </div>

      {reversed.length === 0 ? (
        <div className="empty-state">
          No deliveries yet for this match. The live simulator bowls a ball every ~2.5 seconds.
        </div>
      ) : (
        <ol className="feed-list" aria-label="Ball by ball feed">
          {reversed.slice(0, 30).map((ball) => {
            const info = getBallChipInfo(ball)
            const overLabel = formatBallOverLabel(ball)
            const isEndOfOver = ball.isLegal && ball.ballInOver === 6
            const matchBallNum = Number(ball.seq) - cycleStartSeq
            return (
              <li key={ball.seq} className="feed-item">
                <span className={`ball-chip ${info.cls}`} aria-label={info.desc}>
                  {info.label}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="feed-meta">
                    <span className="feed-over">
                      Inn {ball.innings} · {overLabel}
                      {isEndOfOver && (
                        <span style={{ color: 'var(--emerald)', fontWeight: 600 }}> (End of Over {ball.over})</span>
                      )}
                    </span>
                    <span className="feed-matchup">
                      {ball.bowler} to {ball.batter}
                    </span>
                    <span className="feed-seq">
                      {matchBallNum > 0 ? `Match ball ${matchBallNum} · ` : ''}
                      {ball.createdAt ? `${formatBallTime(ball.createdAt)} · ` : ''}#{ball.seq}
                    </span>
                  </div>
                  {ball.commentary ? (
                    <p className="feed-commentary">{ball.commentary}</p>
                  ) : (
                    <p className="feed-commentary pending">Generating commentary…</p>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}

      {(batters.length > 0 || bowlers.length > 0) && (
        <div className="tables-grid">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Batter</th>
                  <th className="num">R</th>
                  <th className="num">B</th>
                  <th className="num">4s</th>
                  <th className="num">6s</th>
                  <th className="num">SR</th>
                </tr>
              </thead>
              <tbody>
                {batters.map((b) => (
                  <tr key={b.name}>
                    <td>
                      {b.name}
                      {!b.out && <span style={{ color: 'var(--emerald)' }}> *</span>}
                    </td>
                    <td className="num">{b.runs}</td>
                    <td className="num">{b.balls}</td>
                    <td className="num">{b.fours}</td>
                    <td className="num">{b.sixes}</td>
                    <td className="num">
                      {b.strikeRate !== undefined
                        ? Number(b.strikeRate).toFixed(1)
                        : b.balls > 0
                          ? ((b.runs * 100) / b.balls).toFixed(1)
                          : '0.0'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Bowler</th>
                  <th className="num">O</th>
                  <th className="num">R</th>
                  <th className="num">W</th>
                  <th className="num">Econ</th>
                </tr>
              </thead>
              <tbody>
                {bowlers.map((w) => (
                  <tr key={w.name}>
                    <td>{w.name}</td>
                    <td className="num">{w.overs}</td>
                    <td className="num">{w.runs}</td>
                    <td className="num">{w.wickets}</td>
                    <td className="num">
                      {w.economy !== undefined
                        ? Number(w.economy).toFixed(2)
                        : w.legalBalls > 0
                          ? ((w.runs * 6) / w.legalBalls).toFixed(2)
                          : '0.00'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {overBreakdown.length > 0 && (
        <div className="over-chart-card">
          <div className="panel-heading" style={{ marginBottom: 8 }}>
            <h3 style={{ margin: 0, fontSize: '0.88rem' }}>Runs per over (Innings {scoreboard.innings})</h3>
            <span className="panel-sub">Red dot = wicket</span>
          </div>
          <div className="over-bars" role="img" aria-label="Runs per over bar chart">
            {overBreakdown.map((ov) => {
              const heightPct = Math.max(8, Math.round((ov.runs / maxOverRuns) * 100))
              return (
                <div key={ov.over} className="over-bar-col" title={`Over ${ov.over}: ${ov.runs} runs, ${ov.wickets} wicket(s)`}>
                  <span className="over-bar-runs">{ov.runs}</span>
                  <div className="over-bar-track">
                    <div className={`over-bar-fill ${ov.wickets > 0 ? 'has-wkt' : ''}`} style={{ height: `${heightPct}%` }} />
                  </div>
                  <span className="over-bar-num">
                    {ov.over}
                    {ov.wickets > 0 && (
                      <>
                        <span className="wkt-dot" aria-hidden="true" />
                        <span className="sr-only">
                          {' '}({ov.wickets} wicket{ov.wickets === 1 ? '' : 's'})
                        </span>
                      </>
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
