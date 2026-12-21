function formatOvers(legalBalls) {
  const completed = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${completed}.${rem}`;
}

function calcRunRate(runs, legalBalls) {
  if (legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function formatBall(row) {
  return {
    type: 'ball',
    seq: Number(row.seq),
    matchId: row.match_id,
    innings: Number(row.innings),
    over: Number(row.over_num),
    ballInOver: Number(row.ball_in_over),
    isLegal: Boolean(row.is_legal),
    runsOffBat: Number(row.runs_off_bat),
    extras: Number(row.extras),
    extraType: row.extra_type || null,
    totalRuns: Number(row.total_runs),
    isWicket: Boolean(row.is_wicket),
    wicketType: row.wicket_type || null,
    dismissedBatter: row.dismissed_batter || null,
    batter: row.batter,
    bowler: row.bowler,
    commentary: row.commentary || null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function formatMatch(row) {
  return {
    id: row.id,
    title: row.title,
    teamA: row.team_a,
    teamB: row.team_b,
    status: row.status,
    oversLimit: Number(row.overs_limit),
    currentInnings: Number(row.current_innings),
    battingTeam: row.batting_team,
    bowlingTeam: row.bowling_team,
    cycleStartSeq: Number(row.cycle_start_seq || 0),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function emptyInningsSummary(inningsNum, teamName) {
  return {
    innings: inningsNum,
    team: teamName,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    extras: 0,
    fours: 0,
    sixes: 0,
  };
}

/**
 * Computes exact ball-by-ball scoreboard metrics from a list of formatted balls
 * (or raw DB rows) belonging to the match's current cycle.
 * Overs and run rate count legal deliveries only.
 */
function computeScoreboard(rawBalls, match) {
  const cycleStartSeq = Number(match.cycle_start_seq ?? match.cycleStartSeq ?? 0);
  const oversLimit = Number(match.overs_limit ?? match.oversLimit ?? 20);
  const currentInnings = Number(match.current_innings ?? match.currentInnings ?? 1);
  const teamA = match.team_a ?? match.teamA ?? 'TEAM A';
  const teamB = match.team_b ?? match.teamB ?? 'TEAM B';

  const balls = rawBalls
    .map((b) => (b.ballInOver !== undefined ? b : formatBall(b)))
    .filter((b) => b.seq > cycleStartSeq)
    .sort((a, b) => a.seq - b.seq);

  const inningsMap = {
    1: emptyInningsSummary(1, teamA),
    2: emptyInningsSummary(2, teamB),
  };

  const battersByInnings = { 1: new Map(), 2: new Map() };
  const bowlersByInnings = { 1: new Map(), 2: new Map() };

  for (const ball of balls) {
    const inn = inningsMap[ball.innings];
    if (!inn) continue;

    inn.runs += ball.totalRuns;
    inn.extras += ball.extras;
    if (ball.isWicket) inn.wickets += 1;
    if (ball.isLegal) inn.legalBalls += 1;
    if (ball.runsOffBat === 4) inn.fours += 1;
    if (ball.runsOffBat === 6) inn.sixes += 1;

    // Batter stats (wide deliveries don't count as balls faced)
    const bMap = battersByInnings[ball.innings];
    if (!bMap.has(ball.batter)) {
      bMap.set(ball.batter, { name: ball.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
    }
    const batter = bMap.get(ball.batter);
    batter.runs += ball.runsOffBat;
    if (ball.extraType !== 'wide') batter.balls += 1;
    if (ball.runsOffBat === 4) batter.fours += 1;
    if (ball.runsOffBat === 6) batter.sixes += 1;

    if (ball.isWicket && ball.dismissedBatter) {
      if (!bMap.has(ball.dismissedBatter)) {
        bMap.set(ball.dismissedBatter, {
          name: ball.dismissedBatter,
          runs: 0,
          balls: 0,
          fours: 0,
          sixes: 0,
          out: false,
        });
      }
      bMap.get(ball.dismissedBatter).out = true;
    }

    // Bowler stats (byes/legbyes are not charged to the bowler; run-outs aren't bowler wickets)
    const wMap = bowlersByInnings[ball.innings];
    if (!wMap.has(ball.bowler)) {
      wMap.set(ball.bowler, { name: ball.bowler, legalBalls: 0, overs: '0.0', runs: 0, wickets: 0 });
    }
    const bowler = wMap.get(ball.bowler);
    if (ball.isLegal) bowler.legalBalls += 1;
    const chargedExtras =
      ball.extraType === 'wide' || ball.extraType === 'noball' ? ball.extras : 0;
    bowler.runs += ball.runsOffBat + chargedExtras;
    if (ball.isWicket && ball.wicketType !== 'run out') bowler.wickets += 1;
  }

  for (const num of [1, 2]) {
    const inn = inningsMap[num];
    inn.overs = formatOvers(inn.legalBalls);
    inn.runRate = calcRunRate(inn.runs, inn.legalBalls);
    for (const bowler of bowlersByInnings[num].values()) {
      bowler.overs = formatOvers(bowler.legalBalls);
    }
  }

  const active = inningsMap[currentInnings] || inningsMap[1];
  const lastBall = balls.length > 0 ? balls[balls.length - 1] : null;
  const target = currentInnings === 2 ? inningsMap[1].runs + 1 : null;
  const currentOver = Math.min(oversLimit, Math.floor(active.legalBalls / 6) + 1);
  const ballsInCurrentOver = active.legalBalls % 6;

  return {
    innings: currentInnings,
    battingTeam: active.team,
    bowlingTeam: currentInnings === 1 ? teamB : teamA,
    runs: active.runs,
    wickets: active.wickets,
    legalBalls: active.legalBalls,
    overs: active.overs,
    oversLimit,
    runRate: active.runRate,
    extras: active.extras,
    target,
    currentOver,
    ballsInCurrentOver,
    lastSeq: lastBall ? lastBall.seq : cycleStartSeq,
    lastBall,
    innings1: inningsMap[1],
    innings2: inningsMap[2],
    batters: Array.from(battersByInnings[currentInnings].values()),
    bowlers: Array.from(bowlersByInnings[currentInnings].values()),
  };
}

module.exports = {
  formatOvers,
  calcRunRate,
  formatBall,
  formatMatch,
  computeScoreboard,
};
