const db = require('../db');

const BUCKETS = ['0-5', '6-10', '11+'];

function isValidBucket(bucket) {
  return typeof bucket === 'string' && BUCKETS.includes(bucket);
}

function runsToBucket(runs) {
  const n = Number(runs);
  if (n <= 5) return '0-5';
  if (n <= 10) return '6-10';
  return '11+';
}

/**
 * Scores a prediction against actual runs in an over:
 * - 10 points for exact bucket match
 * - 3 points for adjacent ("next") bucket
 * - 0 points otherwise
 */
function scorePrediction(predictedBucket, actualRuns) {
  const predIdx = BUCKETS.indexOf(predictedBucket);
  if (predIdx === -1) return 0;
  const actualIdx = BUCKETS.indexOf(runsToBucket(actualRuns));
  const diff = Math.abs(predIdx - actualIdx);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

/**
 * Scores all unscored predictions for a completed over in the given cycle inside the caller's DB transaction.
 * Returns { scoredCount, actualRuns, actualBucket }.
 */
async function scoreOverPredictions(client, matchId, cycle, innings, overNum, actualRuns) {
  const actualBucket = runsToBucket(actualRuns);

  const res = await client.query(
    `UPDATE predictions
     SET points_awarded = CASE
       WHEN bucket = $5 THEN 10
       WHEN ($5 = '0-5' AND bucket = '6-10')
         OR ($5 = '6-10' AND bucket IN ('0-5', '11+'))
         OR ($5 = '11+' AND bucket = '6-10') THEN 3
       ELSE 0
     END
     WHERE match_id = $1
       AND cycle = $2
       AND innings = $3
       AND over_num = $4
       AND points_awarded IS NULL`,
    [matchId, Number(cycle || 0), innings, overNum, actualBucket]
  );

  return {
    scoredCount: res.rowCount,
    actualRuns: Number(actualRuns),
    actualBucket,
  };
}

/**
 * Returns ranked leaderboard rows for a single cycle of a match.
 * Defaults to the match's current matches.cycle_start_seq when cycle is omitted.
 */
async function getLeaderboard(matchId, cycle = null) {
  let targetCycle = cycle;
  if (targetCycle === null || targetCycle === undefined) {
    const matchRes = await db.query('SELECT cycle_start_seq FROM matches WHERE id = $1', [matchId]);
    targetCycle = Number(matchRes.rows[0]?.cycle_start_seq || 0);
  } else {
    targetCycle = Number(targetCycle);
  }

  const result = await db.query(
    `SELECT
       u.id AS user_id,
       u.name,
       COALESCE(SUM(p.points_awarded), 0)::INT AS total_points,
       COUNT(p.id)::INT AS predictions_count,
       COUNT(p.points_awarded)::INT AS scored_count,
       COUNT(*) FILTER (WHERE p.points_awarded = 10)::INT AS exact_hits,
       COUNT(*) FILTER (WHERE p.points_awarded = 3)::INT AS adjacent_hits
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 AND p.cycle = $2
     GROUP BY u.id, u.name
     ORDER BY total_points DESC, exact_hits DESC, scored_count DESC, u.name ASC`,
    [matchId, targetCycle]
  );

  return result.rows.map((row, idx) => ({
    rank: idx + 1,
    userId: Number(row.user_id),
    name: row.name,
    totalPoints: Number(row.total_points),
    predictionsCount: Number(row.predictions_count),
    scoredCount: Number(row.scored_count),
    exactHits: Number(row.exact_hits),
    adjacentHits: Number(row.adjacent_hits),
  }));
}

/**
 * Finds the most recent previous cycle with predictions before currentCycle.
 * Returns null when no previous cycle exists.
 */
async function getPreviousCycle(matchId, currentCycle) {
  const res = await db.query(
    `SELECT MAX(cycle)::INT AS prev_cycle
     FROM predictions
     WHERE match_id = $1 AND cycle < $2`,
    [matchId, Number(currentCycle || 0)]
  );
  const val = res.rows[0]?.prev_cycle;
  return val === null || val === undefined ? null : Number(val);
}

/**
 * Computes the single next over a fan is allowed to predict for a match:
 * - While status === 'completed': innings 1, over 1, cycle = maxSeqAll (next loop's cycle_start_seq).
 * - Otherwise: maxOver = highest over_num with any ball in current innings & cycle (0 if none).
 *   - maxOver === 0 -> (currentInnings, 1, cycleStartSeq)
 *   - maxOver < oversLimit -> (currentInnings, maxOver + 1, cycleStartSeq)
 *   - maxOver >= oversLimit && currentInnings === 1 -> (2, 1, cycleStartSeq)
 *   - maxOver >= oversLimit && currentInnings === 2 -> null (final over of match in progress)
 */
function getNextAllowedPrediction(match, maxOverInCurrentInnings, maxSeqAll = 0) {
  const oversLimit = Number(match.overs_limit ?? match.oversLimit ?? 20);
  const currentInnings = Number(match.current_innings ?? match.currentInnings ?? 1);
  const cycleStartSeq = Number(match.cycle_start_seq ?? match.cycleStartSeq ?? 0);

  if (match.status === 'completed') {
    return { innings: 1, over: 1, cycle: Number(maxSeqAll || 0) };
  }

  const maxOver = Number(maxOverInCurrentInnings || 0);
  if (maxOver <= 0) {
    return { innings: currentInnings, over: 1, cycle: cycleStartSeq };
  }
  if (maxOver < oversLimit) {
    return { innings: currentInnings, over: maxOver + 1, cycle: cycleStartSeq };
  }
  if (currentInnings === 1) {
    return { innings: 2, over: 1, cycle: cycleStartSeq };
  }
  return null;
}

module.exports = {
  BUCKETS,
  isValidBucket,
  runsToBucket,
  scorePrediction,
  scoreOverPredictions,
  getNextAllowedPrediction,
  getLeaderboard,
  getPreviousCycle,
};
