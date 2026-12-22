const { WebSocketServer, WebSocket } = require('ws');
const db = require('../db');
const { formatBall, formatMatch, computeScoreboard } = require('../services/scoreboard');
const { loadMatchSnapshotSingleFlight } = require('../services/snapshotCache');

const HEARTBEAT_INTERVAL_MS = 30_000;

// matchId -> Set<WebSocket>
const rooms = new Map();
let wssInstance = null;
let heartbeatTimer = null;

function addClient(matchId, ws) {
  if (!rooms.has(matchId)) {
    rooms.set(matchId, new Set());
  }
  rooms.get(matchId).add(ws);
}

function removeClient(matchId, ws) {
  const room = rooms.get(matchId);
  if (!room) return;
  room.delete(ws);
  if (room.size === 0) {
    rooms.delete(matchId);
  }
}

function safeSend(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(data);
  }
}

/**
 * Broadcasts a live ball message to all clients subscribed to matchId.
 * Serializes once per ball for fast fan-out. Clients currently finishing
 * initial snapshot or reconnect replay buffer live balls so strict ordering is preserved.
 */
function broadcastBall(matchId, ballMessage) {
  const room = rooms.get(matchId);
  if (!room || room.size === 0) return;

  const payload = JSON.stringify(ballMessage);
  const seq = Number(ballMessage.seq);

  for (const ws of room) {
    if (ws.readyState !== WebSocket.OPEN) continue;

    if (ws._replaying) {
      ws._buffer.push({ seq, payload });
      continue;
    }

    if (seq > ws._lastSentSeq) {
      ws._lastSentSeq = seq;
      safeSend(ws, payload);
    }
  }
}

/**
 * Broadcasts a non-ball realtime event (e.g. leaderboard update, chat, summary)
 * to all open WebSocket clients subscribed to matchId.
 */
function broadcastEvent(matchId, eventMessage) {
  const room = rooms.get(matchId);
  if (!room || room.size === 0) return;

  const payload = JSON.stringify(eventMessage);
  for (const ws of room) {
    safeSend(ws, payload);
  }
}

function getClientCount(matchId) {
  const room = rooms.get(matchId);
  return room ? room.size : 0;
}

function drainBuffer(ws) {
  ws._buffer.sort((a, b) => a.seq - b.seq);
  for (const item of ws._buffer) {
    if (item.seq > ws._lastSentSeq) {
      ws._lastSentSeq = item.seq;
      safeSend(ws, item.payload);
    }
  }
  ws._buffer = [];
  ws._replaying = false;
}

async function loadMatchSnapshotFromDb(matchId) {
  const matchRes = await db.query('SELECT * FROM matches WHERE id = $1', [matchId]);
  const matchRow = matchRes.rows[0];
  if (!matchRow) return null;

  const cycleBallsRes = await db.query(
    `SELECT * FROM balls
     WHERE match_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [matchId, Number(matchRow.cycle_start_seq || 0)]
  );

  return {
    match: formatMatch(matchRow),
    scoreboard: computeScoreboard(cycleBallsRes.rows, matchRow),
    recentBalls: cycleBallsRes.rows.slice(-30).map(formatBall),
  };
}

async function sendSnapshotThenLive(ws, matchId) {
  try {
    const snapshot = await loadMatchSnapshotSingleFlight(matchId, () => loadMatchSnapshotFromDb(matchId));
    if (ws.readyState !== WebSocket.OPEN) return;

    if (snapshot) {
      ws._lastSentSeq = Math.max(ws._lastSentSeq, Number(snapshot.scoreboard?.lastSeq || 0));
      safeSend(
        ws,
        JSON.stringify({
          type: 'snapshot',
          match: snapshot.match,
          scoreboard: snapshot.scoreboard,
        })
      );
    }

    drainBuffer(ws);
  } catch (err) {
    console.error('WebSocket snapshot error:', err.message);
    drainBuffer(ws);
  }
}

async function replayMissedBalls(ws, matchId, sinceSeq) {
  try {
    const ballsResult = await db.query(
      `SELECT id, match_id, seq, innings, over_num, ball_in_over, is_legal,
              runs_off_bat, extras, extra_type, total_runs, is_wicket,
              wicket_type, dismissed_batter, batter, bowler, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC`,
      [matchId, sinceSeq]
    );

    if (ws.readyState !== WebSocket.OPEN) return;

    // 1. Send all missed balls from Postgres in strict seq order.
    for (const row of ballsResult.rows) {
      const msg = formatBall(row);
      if (msg.seq > ws._lastSentSeq) {
        ws._lastSentSeq = msg.seq;
        safeSend(ws, JSON.stringify(msg));
      }
    }

    // 2. Drain any live balls that arrived during the DB query, deduplicating by seq.
    drainBuffer(ws);
  } catch (err) {
    console.error('WebSocket replay error:', err.message);
    ws._replaying = false;
    ws._buffer = [];
  }
}

function attachWsHub(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  wssInstance = wss;

  wss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url || '/ws', 'http://localhost');
    const matchId = (reqUrl.searchParams.get('matchId') || '').trim();
    const rawSince = reqUrl.searchParams.get('since');
    const hasSince = rawSince !== null && rawSince.trim() !== '';

    if (!matchId) {
      ws.close(1008, 'matchId query parameter is required');
      return;
    }

    let sinceSeq = 0;
    if (hasSince) {
      const parsedSince = Number(rawSince);
      if (!Number.isInteger(parsedSince) || parsedSince < 0) {
        ws.close(1008, 'since query parameter must be a non-negative integer');
        return;
      }
      sinceSeq = parsedSince;
    }

    ws.isAlive = true;
    ws._matchId = matchId;
    ws._lastSentSeq = hasSince ? sinceSeq : 0;
    ws._replaying = true;
    ws._buffer = [];

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Subscribe BEFORE querying Postgres so no live ball can slip through the gap.
    addClient(matchId, ws);

    ws.on('close', () => {
      removeClient(matchId, ws);
    });

    ws.on('error', () => {
      removeClient(matchId, ws);
    });

    if (hasSince) {
      replayMissedBalls(ws, matchId, sinceSeq);
    } else {
      sendSnapshotThenLive(ws, matchId);
    }
  });

  heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  return wss;
}

function closeWsHub() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (wssInstance) {
    for (const ws of wssInstance.clients) {
      ws.terminate();
    }
    wssInstance.close();
    wssInstance = null;
  }
  rooms.clear();
}

module.exports = {
  attachWsHub,
  closeWsHub,
  broadcastBall,
  broadcastEvent,
  getClientCount,
};
