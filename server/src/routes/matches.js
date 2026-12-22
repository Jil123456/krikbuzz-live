const express = require('express');
const { query } = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { formatBall, formatMatch, computeScoreboard } = require('../services/scoreboard');
const { recordNextBall } = require('../services/ballSimulator');
const { getCachedMatchSnapshot, setCachedMatchSnapshot } = require('../services/snapshotCache');
const { getCurrentCycleSummaries } = require('../services/ai');

const router = express.Router();

// GET /api/matches — list matches with current live scoreboard
router.get('/', async (req, res) => {
  const matchRes = await query('SELECT * FROM matches ORDER BY created_at ASC');
  const matches = [];

  for (const row of matchRes.rows) {
    const ballsRes = await query(
      `SELECT * FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC`,
      [row.id, Number(row.cycle_start_seq || 0)]
    );
    matches.push({
      ...formatMatch(row),
      scoreboard: computeScoreboard(ballsRes.rows, row),
    });
  }

  return res.json({ matches });
});

// GET /api/matches/:id — single match with full scoreboard + latest 30 balls
router.get('/:id', async (req, res) => {
  const cached = getCachedMatchSnapshot(req.params.id);
  if (cached) {
    return res.json(cached);
  }

  const matchRes = await query('SELECT * FROM matches WHERE id = $1', [req.params.id]);
  const row = matchRes.rows[0];
  if (!row) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const ballsRes = await query(
    `SELECT * FROM balls
     WHERE match_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [row.id, Number(row.cycle_start_seq || 0)]
  );

  const payload = {
    match: formatMatch(row),
    scoreboard: computeScoreboard(ballsRes.rows, row),
    // Return only the latest 30 deliveries for fast initial page render.
    // Full replay remains available at GET /api/matches/:id/balls?since=<seq>.
    recentBalls: ballsRes.rows.slice(-30).map(formatBall),
    summaries: getCurrentCycleSummaries(row.id, Number(row.cycle_start_seq || 0)),
  };
  setCachedMatchSnapshot(row.id, payload);
  return res.json(payload);
});

// GET /api/matches/:id/balls?since=<seq> — every ball after seq, in order
router.get('/:id/balls', async (req, res) => {
  const rawSince = req.query.since;
  let sinceSeq = 0;

  if (rawSince !== undefined && rawSince !== '') {
    sinceSeq = Number(rawSince);
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      return res.status(400).json({ error: 'since must be a non-negative integer' });
    }
  }

  const matchRes = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
  if (matchRes.rows.length === 0) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const ballsRes = await query(
    `SELECT id, match_id, seq, innings, over_num, ball_in_over, is_legal,
            runs_off_bat, extras, extra_type, total_runs, is_wicket,
            wicket_type, dismissed_batter, batter, bowler, commentary, created_at
     FROM balls
     WHERE match_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [req.params.id, sinceSeq]
  );

  return res.json({ balls: ballsRes.rows.map(formatBall) });
});

// POST /api/matches/:id/simulate — admin only; generates & broadcasts 1 delivery
router.post('/:id/simulate', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const result = await recordNextBall(req.params.id, { loop: req.params.id === 'demo' });
    return res.status(201).json(result);
  } catch (err) {
    if (err.statusCode === 404) {
      return res.status(404).json({ error: err.message });
    }
    throw err;
  }
});

module.exports = router;
