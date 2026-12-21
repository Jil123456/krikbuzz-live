const express = require('express');
const { query } = require('../db');
const { askTheMatch } = require('../services/ai');

const router = express.Router({ mergeParams: true });

// POST /api/matches/:id/ask { question } -> { answer, source }
router.post('/ask', async (req, res) => {
  const matchId = req.params.id;
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';

  if (question.length < 1 || question.length > 300) {
    return res.status(400).json({ error: 'question must be between 1 and 300 characters' });
  }

  const matchRes = await query('SELECT * FROM matches WHERE id = $1', [matchId]);
  const match = matchRes.rows[0];
  if (!match) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const ballsRes = await query(
    `SELECT * FROM balls
     WHERE match_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [matchId, Number(match.cycle_start_seq || 0)]
  );

  const result = await askTheMatch(question, match, ballsRes.rows);
  return res.json(result);
});

module.exports = router;
