export function formatBallOverLabel(ball) {
  const num = Math.min(6, Math.max(1, Number(ball.ballInOver) || 1))
  const base = `${Number(ball.over) - 1}.${num}`
  if (ball.extraType === 'wide') return `${base} wd`
  if (ball.extraType === 'noball') return `${base} nb`
  return base
}

export function getBallChipInfo(ball) {
  if (ball.isWicket) return { label: 'W', cls: 'wicket', desc: 'Wicket' }
  if (ball.extraType === 'wide') return { label: `${ball.totalRuns}wd`, cls: 'extra', desc: 'Wide' }
  if (ball.extraType === 'noball') return { label: `${ball.totalRuns}nb`, cls: 'extra', desc: 'No ball' }
  if (ball.extraType === 'bye') return { label: `${ball.totalRuns}b`, cls: 'extra', desc: 'Bye' }
  if (ball.extraType === 'legbye') return { label: `${ball.totalRuns}lb`, cls: 'extra', desc: 'Leg bye' }
  if (ball.runsOffBat === 6) return { label: '6', cls: 'six', desc: 'Six runs' }
  if (ball.runsOffBat === 4) return { label: '4', cls: 'four', desc: 'Four runs' }
  if (ball.totalRuns === 0) return { label: '0', cls: 'dot', desc: 'Dot ball' }
  return { label: String(ball.totalRuns), cls: 'run', desc: `${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'}` }
}
