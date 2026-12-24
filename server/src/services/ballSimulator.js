const db = require('../db');
const { formatBall, formatMatch, computeScoreboard } = require('./scoreboard');
const { scoreOverPredictions, getLeaderboard } = require('./predictions');
const {
  buildFallbackCommentary,
  generateAndPersistCommentary,
  broadcastInningsSummary,
  getCurrentCycleSummaries,
  setActiveSummaryCycle,
} = require('./ai');
const { broadcastBall, broadcastEvent } = require('../ws/hub');
const { setCachedMatchSnapshot } = require('./snapshotCache');
const { getLineup } = require('./lineups');

const WICKET_TYPES = ['caught', 'bowled', 'lbw', 'caught', 'run out', 'stumped'];

const DEFAULT_SIM_INTERVAL_MS = 1500;
const DEFAULT_MAX_BALLS_RETAINED = 5000;
const MAX_WICKETS = 10;

function getMaxBallsRetained() {
  const raw = process.env.MAX_BALLS_RETAINED;
  if (raw === undefined || raw === '') return DEFAULT_MAX_BALLS_RETAINED;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : DEFAULT_MAX_BALLS_RETAINED;
}

/**
 * Deletes old archived balls beyond the retention window while preserving:
 * - The entire current match cycle (seq > cycleStartSeq)
 * - At least `maxRetained` preceding deliveries for reconnect replay
 * - Ever-increasing `seq` (MAX(seq) is never reset)
 * - All rows in `predictions` and `chat_messages`
 */
async function pruneOldBalls(matchId, cycleStartSeq, maxRetained = getMaxBallsRetained()) {
  if (!Number.isInteger(maxRetained) || maxRetained <= 0) {
    return { deleted: 0, cutoffSeq: 0 };
  }
  const cutoffSeq = Number(cycleStartSeq || 0) - maxRetained;
  if (cutoffSeq <= 0) {
    return { deleted: 0, cutoffSeq: 0 };
  }
  const res = await db.query(
    'DELETE FROM balls WHERE match_id = $1 AND seq <= $2',
    [matchId, cutoffSeq]
  );
  return { deleted: res.rowCount || 0, cutoffSeq };
}

// In-process per-match mutex so concurrent simulator ticks & admin calls never race on seq.
const matchLocks = new Map();
let demoTimer = null;
let demoStopped = false;

function withMatchLock(matchId, fn) {
  const prev = matchLocks.get(matchId) || Promise.resolve();
  const next = prev.then(fn, fn);
  matchLocks.set(
    matchId,
    next.catch(() => {})
  );
  return next;
}

function pickRandomOutcome() {
  const roll = Math.random();
  if (roll < 0.03) {
    return { isLegal: false, runsOffBat: 0, extras: 1, extraType: 'wide', isWicket: false, wicketType: null };
  }
  if (roll < 0.05) {
    const runs = Math.random() < 0.35 ? 4 : Math.random() < 0.5 ? 1 : 0;
    return { isLegal: false, runsOffBat: runs, extras: 1, extraType: 'noball', isWicket: false, wicketType: null };
  }
  if (roll < 0.07) {
    return { isLegal: true, runsOffBat: 0, extras: Math.random() < 0.5 ? 1 : 2, extraType: 'legbye', isWicket: false, wicketType: null };
  }
  if (roll < 0.08) {
    return { isLegal: true, runsOffBat: 0, extras: 1, extraType: 'bye', isWicket: false, wicketType: null };
  }
  if (roll < 0.13) {
    const wicketType = WICKET_TYPES[Math.floor(Math.random() * WICKET_TYPES.length)];
    return { isLegal: true, runsOffBat: 0, extras: 0, extraType: null, isWicket: true, wicketType };
  }
  if (roll < 0.38) {
    return { isLegal: true, runsOffBat: 0, extras: 0, extraType: null, isWicket: false, wicketType: null };
  }
  if (roll < 0.65) {
    return { isLegal: true, runsOffBat: 1, extras: 0, extraType: null, isWicket: false, wicketType: null };
  }
  if (roll < 0.77) {
    return { isLegal: true, runsOffBat: 2, extras: 0, extraType: null, isWicket: false, wicketType: null };
  }
  if (roll < 0.80) {
    return { isLegal: true, runsOffBat: 3, extras: 0, extraType: null, isWicket: false, wicketType: null };
  }
  if (roll < 0.92) {
    return { isLegal: true, runsOffBat: 4, extras: 0, extraType: null, isWicket: false, wicketType: null };
  }
  return { isLegal: true, runsOffBat: 6, extras: 0, extraType: null, isWicket: false, wicketType: null };
}

/**
 * Replays current innings deliveries using cricket strike-rotation rules:
 * - Odd batter runs (or odd bye/legbye runs) rotate strike.
 * - Wickets bring in the next batter from the lineup.
 * - Strike rotates at the end of every completed over (6th legal ball).
 */
function getCurrentParticipants(battingTeam, bowlingTeam, currentInningsBalls) {
  const batting = getLineup(battingTeam).batters;
  const bowling = getLineup(bowlingTeam).bowlers;

  let strikerIdx = 0;
  let nonStrikerIdx = 1;
  let nextBatterIdx = 2;
  let legalBalls = 0;

  for (const ball of currentInningsBalls) {
    const runningRuns =
      ball.extra_type === 'wide'
        ? 0
        : Number(ball.runs_off_bat || 0) +
          (ball.extra_type === 'bye' || ball.extra_type === 'legbye' ? Number(ball.extras || 0) : 0);

    if (runningRuns % 2 === 1) {
      [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
    }

    if (ball.is_wicket && nextBatterIdx < batting.length) {
      strikerIdx = nextBatterIdx;
      nextBatterIdx += 1;
    }

    if (ball.is_legal) {
      legalBalls += 1;
      if (legalBalls % 6 === 0) {
        [strikerIdx, nonStrikerIdx] = [nonStrikerIdx, strikerIdx];
      }
    }
  }

  const overIndex = Math.floor(legalBalls / 6);
  return {
    batter: batting[strikerIdx] || batting[batting.length - 1],
    nonStriker: batting[nonStrikerIdx] || batting[batting.length - 1],
    bowler: bowling[overIndex % bowling.length],
  };
}

/**
 * Records the next delivery for a match inside a Postgres transaction,
 * automatically transitioning innings and looping when a match completes.
 * Broadcasts the committed ball immediately over WebSocket.
 */
async function recordNextBall(matchId, { loop = false } = {}) {
  return withMatchLock(matchId, async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      if (matchRes.rows.length === 0) {
        await client.query('ROLLBACK');
        const err = new Error(`Match "${matchId}" not found`);
        err.statusCode = 404;
        throw err;
      }

      let match = matchRes.rows[0];

      const maxSeqRes = await client.query(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = $1',
        [matchId]
      );
      const lastSeqOverall = Number(maxSeqRes.rows[0].max_seq);
      const nextSeq = lastSeqOverall + 1;

      let cycleStartSeq = Number(match.cycle_start_seq || 0);
      let currentInnings = Number(match.current_innings);
      let battingTeam = match.batting_team;
      let bowlingTeam = match.bowling_team;
      const oversLimit = Number(match.overs_limit);

      // Load balls from the current cycle to check innings/match state.
      let cycleBallsRes = await client.query(
        `SELECT * FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [matchId, cycleStartSeq]
      );
      let cycleBalls = cycleBallsRes.rows;

      let startedNewCycle = false;
      let previousCycle = cycleStartSeq;

      // If previous delivery completed the match (and looping is enabled), start a fresh cycle
      // while keeping `seq` strictly increasing forever so reconnect replay never breaks.
      if (loop && match.status === 'completed') {
        previousCycle = cycleStartSeq;
        cycleStartSeq = lastSeqOverall;
        startedNewCycle = true;
        currentInnings = 1;
        battingTeam = match.team_a;
        bowlingTeam = match.team_b;
        cycleBalls = [];
        const updated = await client.query(
          `UPDATE matches
           SET status = 'live', current_innings = 1, batting_team = $2, bowling_team = $3,
               cycle_start_seq = $4, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [matchId, battingTeam, bowlingTeam, cycleStartSeq]
        );
        match = updated.rows[0];
      }

      const inningsBalls = cycleBalls.filter((b) => Number(b.innings) === currentInnings);
      const legalBallsBefore = inningsBalls.filter((b) => b.is_legal).length;
      const overNum = Math.floor(legalBallsBefore / 6) + 1;
      const legalInOverBefore = inningsBalls.filter(
        (b) => Number(b.over_num) === overNum && b.is_legal
      ).length;
      // Cricket notation: ball_in_over counts legal deliveries only (strictly 1..6).
      // Wides/no-balls keep the upcoming legal ball slot so overs never show .7 or .8.
      const ballInOver = Math.min(6, legalInOverBefore + 1);

      const { batter, bowler } = getCurrentParticipants(battingTeam, bowlingTeam, inningsBalls);
      const outcome = pickRandomOutcome();
      const totalRuns = outcome.runsOffBat + outcome.extras;
      const dismissedBatter = outcome.isWicket ? batter : null;
      // Instant template commentary built strictly from this ball's data (runs, wicket, extras, batter, bowler).
      const templateCommentary = buildFallbackCommentary({
        over: overNum,
        ballInOver,
        innings: currentInnings,
        batter,
        bowler,
        runsOffBat: outcome.runsOffBat,
        extras: outcome.extras,
        extraType: outcome.extraType,
        totalRuns,
        isWicket: outcome.isWicket,
        wicketType: outcome.wicketType,
        dismissedBatter,
      });

      const insertRes = await client.query(
        `INSERT INTO balls (
           match_id, seq, innings, over_num, ball_in_over, is_legal,
           runs_off_bat, extras, extra_type, total_runs,
           is_wicket, wicket_type, dismissed_batter, batter, bowler, commentary
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING *`,
        [
          matchId,
          nextSeq,
          currentInnings,
          overNum,
          ballInOver,
          outcome.isLegal,
          outcome.runsOffBat,
          outcome.extras,
          outcome.extraType,
          totalRuns,
          outcome.isWicket,
          outcome.wicketType,
          dismissedBatter,
          batter,
          bowler,
          templateCommentary,
        ]
      );

      const newBallRow = insertRes.rows[0];
      const allCycleBallsAfter = [...cycleBalls, newBallRow];

      // Determine innings / match transition after recording this delivery.
      const innBallsAfter = allCycleBallsAfter.filter((b) => Number(b.innings) === currentInnings);
      const innLegalAfter = innBallsAfter.filter((b) => b.is_legal).length;
      const innWicketsAfter = innBallsAfter.filter((b) => b.is_wicket).length;
      const innRunsAfter = innBallsAfter.reduce((sum, b) => sum + Number(b.total_runs), 0);

      let nextStatus = 'live';
      let nextInnings = currentInnings;
      let nextBatting = battingTeam;
      let nextBowling = bowlingTeam;
      let inningsEnded = false;

      if (currentInnings === 1) {
        if (innWicketsAfter >= MAX_WICKETS || innLegalAfter >= oversLimit * 6) {
          inningsEnded = true;
          nextInnings = 2;
          nextBatting = match.team_b;
          nextBowling = match.team_a;
        }
      } else {
        const inn1Runs = allCycleBallsAfter
          .filter((b) => Number(b.innings) === 1)
          .reduce((sum, b) => sum + Number(b.total_runs), 0);
        const chased = innRunsAfter > inn1Runs;
        if (chased || innWicketsAfter >= MAX_WICKETS || innLegalAfter >= oversLimit * 6) {
          inningsEnded = true;
          nextStatus = 'completed';
        }
      }

      // Score predictions once an over finishes (6 legal balls or innings ended early).
      const legalInOverAfter = innBallsAfter.filter(
        (b) => Number(b.over_num) === overNum && b.is_legal
      ).length;
      const overCompleted =
        (outcome.isLegal && legalInOverAfter >= 6) || inningsEnded;

      let scoringSummary = null;
      if (overCompleted) {
        const overRuns = innBallsAfter
          .filter((b) => Number(b.over_num) === overNum)
          .reduce((sum, b) => sum + Number(b.total_runs), 0);
        scoringSummary = await scoreOverPredictions(
          client,
          matchId,
          cycleStartSeq,
          currentInnings,
          overNum,
          overRuns
        );
      }

      const updatedMatchRes = await client.query(
        `UPDATE matches
         SET status = $2, current_innings = $3, batting_team = $4, bowling_team = $5,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [matchId, nextStatus, nextInnings, nextBatting, nextBowling]
      );
      const updatedMatch = updatedMatchRes.rows[0];

      await client.query('COMMIT');

      const scoreboard = computeScoreboard(allCycleBallsAfter, updatedMatch);
      const formattedMatch = formatMatch(updatedMatch);
      const ballMessage = {
        ...formatBall(newBallRow),
        scoreboard,
      };

      if (startedNewCycle) {
        setActiveSummaryCycle(matchId, cycleStartSeq);
      }

      // Warm the in-memory snapshot cache immediately after commit so new page loads are <5ms.
      setCachedMatchSnapshot(matchId, {
        match: formattedMatch,
        scoreboard,
        recentBalls: allCycleBallsAfter.slice(-30).map(formatBall),
        summaries: getCurrentCycleSummaries(matchId, cycleStartSeq),
      });

      if (startedNewCycle) {
        broadcastEvent(matchId, {
          type: 'cycle',
          matchId,
          cycleStartSeq,
          previousCycle,
          match: formattedMatch,
          scoreboard,
        });

        // Keep free-tier Postgres small through long uptimes without blocking live fan-out
        // or deleting predictions/chat or resetting seq.
        if (loop) {
          pruneOldBalls(matchId, cycleStartSeq)
            .then(({ deleted, cutoffSeq }) => {
              if (deleted > 0) {
                console.log(`Pruned ${deleted} archived balls (seq <= ${cutoffSeq}) for match "${matchId}".`);
              }
            })
            .catch((err) => {
              console.error('Ball pruning error:', err.message);
            });
        }
      }

      broadcastBall(matchId, ballMessage);

      // M6a: Generate one-line AI commentary asynchronously (never blocks live feed).
      generateAndPersistCommentary(matchId, ballMessage);

      // G2: Broadcast 3-highlight AI innings summary asynchronously when an innings ends.
      if (inningsEnded) {
        broadcastInningsSummary(updatedMatch, currentInnings, allCycleBallsAfter);
      }

      if (scoringSummary && scoringSummary.scoredCount > 0) {
        getLeaderboard(matchId, cycleStartSeq)
          .then((leaderboard) => {
            broadcastEvent(matchId, {
              type: 'leaderboard',
              matchId,
              cycle: cycleStartSeq,
              innings: currentInnings,
              over: overNum,
              actualRuns: scoringSummary.actualRuns,
              actualBucket: scoringSummary.actualBucket,
              leaderboard,
            });
          })
          .catch((err) => {
            console.error('Leaderboard broadcast error:', err.message);
          });
      }

      return {
        ball: ballMessage,
        match: formattedMatch,
        scoreboard,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

function startDemoSimulator(intervalMs = Number(process.env.SIM_INTERVAL_MS) || DEFAULT_SIM_INTERVAL_MS) {
  if (demoTimer) return;

  demoStopped = false;
  const scheduleNext = (delayMs) => {
    if (demoStopped) return;
    demoTimer = setTimeout(tick, delayMs);
    if (typeof demoTimer.unref === 'function') {
      demoTimer.unref();
    }
  };

  const tick = async () => {
    const startedAt = Date.now();
    try {
      await recordNextBall('demo', { loop: true });
    } catch (err) {
      console.error('Demo simulator tick failed:', err.message);
    } finally {
      // Drift-compensated sequential scheduling: never overlaps AND never skips an entire tick
      // if a remote DB write briefly takes longer than intervalMs.
      const elapsedMs = Date.now() - startedAt;
      scheduleNext(Math.max(0, intervalMs - elapsedMs));
    }
  };

  scheduleNext(intervalMs);
  console.log(`Demo ball simulator started (every ${intervalMs}ms)`);
}

function stopDemoSimulator() {
  demoStopped = true;
  if (demoTimer) {
    clearTimeout(demoTimer);
    demoTimer = null;
  }
}

module.exports = {
  getCurrentParticipants,
  recordNextBall,
  pruneOldBalls,
  startDemoSimulator,
  stopDemoSimulator,
};
