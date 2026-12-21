const express = require('express');
const { query } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { broadcastEvent } = require('../ws/hub');
const { createRateLimiter } = require('../services/rateLimit');
const { moderateMessage } = require('../services/ai');

const router = express.Router({ mergeParams: true });

// M5: 5 chat messages per 10 seconds per user
const chatRateLimiter = createRateLimiter({ maxRequests: 5, windowMs: 10_000 });

function formatChatMessage(row) {
  return {
    id: Number(row.id),
    matchId: row.match_id,
    userId: Number(row.user_id),
    userName: row.user_name,
    text: row.text,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

// GET /api/matches/:id/chat?limit=50 — recent chat messages in chronological order
router.get('/chat', async (req, res) => {
  const matchId = req.params.id;
  const rawLimit = req.query.limit;
  let limit = 50;
  if (rawLimit !== undefined && rawLimit !== '') {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      return res.status(400).json({ error: 'limit must be an integer between 1 and 100' });
    }
    limit = parsed;
  }

  const matchRes = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
  if (matchRes.rows.length === 0) {
    return res.status(404).json({ error: 'Match not found' });
  }

  const result = await query(
    `SELECT id, match_id, user_id, user_name, text, created_at
     FROM (
       SELECT id, match_id, user_id, user_name, text, created_at
       FROM chat_messages
       WHERE match_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2
     ) recent
     ORDER BY created_at ASC, id ASC`,
    [matchId, limit]
  );

  return res.json({ messages: result.rows.map(formatChatMessage) });
});

// POST /api/matches/:id/chat { text } — rate-limited, AI-moderated realtime fan chat
router.post('/chat', requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';

  if (text.length < 1 || text.length > 500) {
    return res.status(400).json({ error: 'Message text must be between 1 and 500 characters' });
  }

  const matchRes = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
  if (matchRes.rows.length === 0) {
    return res.status(404).json({ error: 'Match not found' });
  }

  // Rate limit BEFORE calling AI moderation so spam never burns LLM quota.
  const limitStatus = chatRateLimiter.check(`user:${req.user.id}`);
  if (!limitStatus.allowed) {
    res.set('Retry-After', String(Math.ceil(limitStatus.retryAfterMs / 1000)));
    return res.status(429).json({
      error: 'Rate limit exceeded: max 5 messages per 10 seconds',
      retryAfterMs: limitStatus.retryAfterMs,
    });
  }

  const moderation = await moderateMessage(text);
  if (moderation.flagged) {
    return res.status(422).json({
      error: 'Message blocked by moderation',
      reason: moderation.reason,
    });
  }

  const insertRes = await query(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text)
     VALUES ($1, $2, $3, $4)
     RETURNING id, match_id, user_id, user_name, text, created_at`,
    [matchId, req.user.id, req.user.name, text]
  );

  const message = formatChatMessage(insertRes.rows[0]);
  broadcastEvent(matchId, { type: 'chat', message });

  return res.status(201).json({ message });
});

module.exports = router;
module.exports.chatRateLimiter = chatRateLimiter;
