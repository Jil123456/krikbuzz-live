import { formatBallOverLabel, getBallChipInfo } from '../utils/ballChip'

export function BallFeed({ balls, scoreboard }) {
  const reversed = [...balls].reverse()
  const batters = scoreboard?.batters || []
  const bowlers = scoreboard?.bowlers || []

  return (
    <div className="card">
      <div className="panel-heading">
        <div>
          <h2>Ball-by-ball commentary</h2>
          <p className="panel-sub">AI commentary streams in live without blocking deliveries</p>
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
                    <span className="feed-seq">#{ball.seq}</span>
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
                </tr>
              </thead>
              <tbody>
                {bowlers.map((w) => (
                  <tr key={w.name}>
                    <td>{w.name}</td>
                    <td className="num">{w.overs}</td>
                    <td className="num">{w.runs}</td>
                    <td className="num">{w.wickets}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
