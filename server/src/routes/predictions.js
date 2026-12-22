const express = require('express');
const { pool, query } = require('../db');
const { requireAuth } = require('../middleware/auth');
const {
  isValidBucket,
  getNextAllowedPrediction,
  getLeaderboard,
  getPreviousCycle,
} = require('../services/predictions');

const router = express.Router({ mergeParams: true });

// POST /api/matches/:id/predictions { innings, over, bucket }
router.post('/predictions', requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const innings = Number(req.body?.innings);
  const overNum = Number(req.body?.over);
  const bucket = typeof req.body?.bucket === 'string' ? req.body.bucket.trim() : '';

  if (!Number.isInteger(innings) || (innings !== 1 && innings !== 2)) {
    return res.status(400).json({ error: 'innings must be 1 or 2' });
  }
  if (!Number.isInteger(overNum) || overNum < 1) {
    return res.status(400).json({ error: 'over must be a positive integer' });
  }
  if (!isValidBucket(bucket)) {
    return res.status(400).json({ error: 'bucket must be one of: 0-5, 6-10, 11+' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the match row so no ball can be bowled between checking the allowed over and inserting.
    const matchRes = await client.query(
      'SELECT * FROM matches WHERE id = $1 FOR UPDATE',
      [matchId]
    );
    const match = matchRes.rows[0];
    if (!match) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Match not found' });
    }

    const oversLimit = Number(match.overs_limit);
    if (overNum > oversLimit) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `over must be an integer between 1 and ${oversLimit}` });
    }

    let allowed;
    if (match.status === 'completed') {
      const maxSeqRes = await client.query(
        'SELECT COALESCE(MAX(seq), 0)::INT AS max_seq FROM balls WHERE match_id = $1',
        [matchId]
      );
      allowed = getNextAllowedPrediction(match, 0, maxSeqRes.rows[0].max_seq);
    } else {
      const maxOverRes = await client.query(
        `SELECT COALESCE(MAX(over_num), 0)::INT AS max_over
         FROM balls
         WHERE match_id = $1 AND seq > $2 AND innings = $3`,
        [matchId, Number(match.cycle_start_seq || 0), Number(match.current_innings)]
      );
      allowed = getNextAllowedPrediction(match, maxOverRes.rows[0].max_over, 0);
    }

    if (!allowed) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'No prediction window is currently open until the next match cycle starts',
      });
    }

    if (innings !== allowed.innings || overNum !== allowed.over) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Only the next over (innings ${allowed.innings}, over ${allowed.over}) can be predicted right now`,
      });
    }

    const insertRes = await client.query(
      `INSERT INTO predictions (match_id, user_id, cycle, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, match_id, user_id, cycle, innings, over_num, bucket, points_awarded, created_at`,
      [matchId, req.user.id, allowed.cycle, innings, overNum, bucket]
    );

    await client.query('COMMIT');

    const row = insertRes.rows[0];
    return res.status(201).json({
      prediction: {
        id: Number(row.id),
        matchId: row.match_id,
        userId: Number(row.user_id),
        cycle: Number(row.cycle),
        innings: Number(row.innings),
        over: Number(row.over_num),
        bucket: row.bucket,
        pointsAwarded: row.points_awarded === null ? null : Number(row.points_awarded),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return res.status(409).json({
        error: `You have already submitted a prediction for innings ${innings} over ${overNum}`,
      });
    }
    throw err;
  } finally {
    client.release();
  }
});

// GET /api/matches/:id/predictions/me — authenticated user's predictions for the current cycle
router.get('/predictions/me', requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const matchRes = await query(
    'SELECT id, status, cycle_start_seq FROM matches WHERE id = $1',
    [matchId]
  );
  const match = matchRes.rows[0];
  if (!match) {
    return res.status(404).json({ error: 'Match not found' });
  }

  let cycle = Number(match.cycle_start_seq || 0);
  if (match.status === 'completed') {
    const maxSeqRes = await query(
      'SELECT COALESCE(MAX(seq), 0)::INT AS max_seq FROM balls WHERE match_id = $1',
      [matchId]
    );
    cycle = Number(maxSeqRes.rows[0].max_seq);
  }

  const result = await query(
    `SELECT id, match_id, user_id, cycle, innings, over_num, bucket, points_awarded, created_at
     FROM predictions
     WHERE match_id = $1 AND user_id = $2 AND cycle = $3
     ORDER BY innings ASC, over_num ASC`,
    [matchId, req.user.id, cycle]
  );

  return res.json({
    predictions: result.rows.map((row) => ({
      id: Number(row.id),
      matchId: row.match_id,
      userId: Number(row.user_id),
      cycle: Number(row.cycle),
      innings: Number(row.innings),
      over: Number(row.over_num),
      bucket: row.bucket,
      pointsAwarded: row.points_awarded === null ? null : Number(row.points_awarded),
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    })),
  });
});

// GET /api/matches/:id/leaderboard — public live leaderboard for the current cycle
// Supports optional ?cycle=previous (last completed cycle with predictions) or ?cycle=<int>.
router.get('/leaderboard', async (req, res) => {
  const matchId = req.params.id;
  const matchRes = await query('SELECT id, cycle_start_seq FROM matches WHERE id = $1', [matchId]);
  const match = matchRes.rows[0];
  if (!match) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const currentCycle = Number(match.cycle_start_seq || 0);
  const rawCycle = req.query.cycle;

  if (rawCycle === 'previous') {
    const prevCycle = await getPreviousCycle(matchId, currentCycle);
    if (prevCycle === null) {
      return res.json({ matchId, cycle: null, leaderboard: [] });
    }
    const leaderboard = await getLeaderboard(matchId, prevCycle);
    return res.json({ matchId, cycle: prevCycle, leaderboard });
  }

  let targetCycle = currentCycle;
  if (rawCycle !== undefined && rawCycle !== '') {
    const parsed = Number(rawCycle);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return res.status(400).json({ error: 'cycle must be "previous" or a non-negative integer' });
    }
    targetCycle = parsed;
  }

  const leaderboard = await getLeaderboard(matchId, targetCycle);
  return res.json({ matchId, cycle: targetCycle, leaderboard });
});

module.exports = router;
