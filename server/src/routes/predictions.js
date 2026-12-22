const express = require('express');
const { query } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { isValidBucket, getLeaderboard } = require('../services/predictions');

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
  if (!isValidBucket(bucket)) {
    return res.status(400).json({ error: 'bucket must be one of: 0-5, 6-10, 11+' });
  }

  const matchRes = await query('SELECT * FROM matches WHERE id = $1', [matchId]);
  const match = matchRes.rows[0];
  if (!match) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const oversLimit = Number(match.overs_limit);
  if (!Number.isInteger(overNum) || overNum < 1 || overNum > oversLimit) {
    return res.status(400).json({ error: `over must be an integer between 1 and ${oversLimit}` });
  }

  if (match.status === 'completed') {
    return res.status(409).json({ error: 'Match is completed; predictions are locked' });
  }
  if (innings < Number(match.current_innings)) {
    return res.status(409).json({ error: 'That innings has already ended; predictions are locked' });
  }

  // Lock once ANY ball of that (innings, over) has been bowled in the current cycle.
  const startedRes = await query(
    `SELECT 1 FROM balls
     WHERE match_id = $1 AND seq > $2 AND innings = $3 AND over_num = $4
     LIMIT 1`,
    [matchId, Number(match.cycle_start_seq || 0), innings, overNum]
  );
  if (startedRes.rows.length > 0) {
    return res.status(409).json({
      error: `Predictions for innings ${innings} over ${overNum} are locked because the over has started`,
    });
  }

  try {
    const cycle = Number(match.cycle_start_seq || 0);
    const insertRes = await query(
      `INSERT INTO predictions (match_id, user_id, cycle, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, match_id, user_id, cycle, innings, over_num, bucket, points_awarded, created_at`,
      [matchId, req.user.id, cycle, innings, overNum, bucket]
    );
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
    if (err.code === '23505') {
      return res.status(409).json({
        error: `You have already submitted a prediction for innings ${innings} over ${overNum}`,
      });
    }
    throw err;
  }
});

// GET /api/matches/:id/predictions/me — authenticated user's predictions for the current cycle
router.get('/predictions/me', requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const matchRes = await query('SELECT id, cycle_start_seq FROM matches WHERE id = $1', [matchId]);
  const match = matchRes.rows[0];
  if (!match) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const cycle = Number(match.cycle_start_seq || 0);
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

// GET /api/matches/:id/leaderboard — public live leaderboard
router.get('/leaderboard', async (req, res) => {
  const matchId = req.params.id;
  const matchRes = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
  if (matchRes.rows.length === 0) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const leaderboard = await getLeaderboard(matchId);
  return res.json({ matchId, leaderboard });
});

module.exports = router;
