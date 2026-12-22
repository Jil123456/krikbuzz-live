const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const dotenv = require('dotenv');

// Load server/.env without overriding explicitly supplied env vars (like TEST_DATABASE_URL).
dotenv.config({ path: path.resolve(__dirname, '../.env') });
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
const targetDbUrl = process.env.DATABASE_URL || '';
const skipReason = !targetDbUrl
  ? 'TEST_DATABASE_URL / DATABASE_URL is not set'
  : (!process.env.TEST_DATABASE_URL && targetDbUrl.includes('supabase.co') && process.env.ALLOW_PROD_TEST !== 'true')
    ? 'Refusing to run contract test against Supabase production DATABASE_URL; set TEST_DATABASE_URL to a local/test Postgres DB'
    : false;

const app = require('../src/index');
const { pool, query } = require('../src/db');
const { attachWsHub, closeWsHub } = require('../src/ws/hub');
const { invalidateMatchSnapshot } = require('../src/services/snapshotCache');
const { signToken } = require('../src/middleware/auth');
const { runsToBucket, scorePrediction } = require('../src/services/predictions');
const { chatRateLimiter } = require('../src/routes/chat');
const { askRateLimiter } = require('../src/routes/ask');
const { signupRateLimiter, loginRateLimiter } = require('../src/routes/auth');

function openClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const balls = [];
    const events = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') {
        balls.push({ msg, receivedAt: Date.now() });
      } else {
        events.push(msg);
      }
    });
    ws.once('open', () => resolve({ ws, balls, events }));
    ws.once('error', reject);
  });
}

test('full API and WebSocket contract against Postgres', { skip: skipReason }, async () => {
  const ts = Date.now();
  const matchId = `contract-${ts}`;
  const createdUserIds = [];
  const clients = [];

  const server = http.createServer(app);
  attachWsHub(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}/ws`;
  chatRateLimiter.reset();
  askRateLimiter.reset();
  signupRateLimiter.reset();
  loginRateLimiter.reset();
  // Use deterministic grounded AI inside contract tests so repeated runs never hit LLM 429s.
  const savedLlmKey = process.env.LLM_API_KEY;
  const savedAdminEmail = process.env.ADMIN_EMAIL;
  delete process.env.LLM_API_KEY;
  const fanEmail = `contract-fan-${ts}@example.com`;
  process.env.ADMIN_EMAIL = fanEmail;

  try {
    // Health & helmet security headers
    let res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.deepEqual(await res.json(), { status: 'ok' });

    // Auth signup (attempt role spoofing + ADMIN_EMAIL match must still create role 'fan') & login
    res = await fetch(`${base}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fanEmail, password: 'Password123!', name: 'Contract Fan', role: 'admin' }),
    });
    assert.equal(res.status, 201);
    const signupData = await res.json();
    createdUserIds.push(signupData.user.id);
    assert.equal(signupData.user.role, 'fan');
    assert.equal(signupData.user.password_hash, undefined);

    res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fanEmail, password: 'Password123!' }),
    });
    assert.equal(res.status, 200);
    const fanToken = (await res.json()).token;

    // Seed an isolated test match
    await query(
      `INSERT INTO matches (id, title, team_a, team_b, status, overs_limit, current_innings, batting_team, bowling_team)
       VALUES ($1, 'Contract Match', 'IND', 'AUS', 'live', 2, 1, 'IND', 'AUS')`,
      [matchId]
    );
    const adminToken = signToken({ id: 999991, email: 'admin@example.com', name: 'Admin', role: 'admin' });

    // Matches & RBAC on /simulate
    res = await fetch(`${base}/api/matches`);
    assert.equal(res.status, 200);
    assert.ok((await res.json()).matches.some((m) => m.id === 'demo'));

    res = await fetch(`${base}/api/matches/${matchId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(res.status, 403);

    // Future over 2 must be rejected before over 1 is bowled (only next over allowed)
    res = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
    });
    assert.equal(res.status, 409);

    // Predictions before over 1 starts
    res = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(res.status, 201);
    const pred1 = await res.json();
    assert.equal(pred1.prediction.cycle, 0);

    // Double prediction blocked
    res = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
    });
    assert.equal(res.status, 409);

    // 50 concurrent WebSocket clients receiving live fan-out < 1s
    const opened = await Promise.all(
      Array.from({ length: 50 }, () => openClient(`${wsBase}?matchId=${matchId}&since=0`))
    );
    clients.push(...opened);
    await new Promise((r) => setTimeout(r, 300));

    let over1Runs = 0;
    let legalInOver1 = 0;
    let maxLatencyMs = 0;
    let lastSim;
    while (legalInOver1 < 6) {
      const simRes = await fetch(`${base}/api/matches/${matchId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(simRes.status, 201);
      lastSim = await simRes.json();
      const sentAt = Date.now();
      const expectedSeq = lastSim.ball.seq;
      over1Runs += lastSim.ball.totalRuns;
      if (lastSim.ball.isLegal) legalInOver1 += 1;

      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && !clients.every((c) => c.balls.some((b) => b.msg.seq === expectedSeq))) {
        await new Promise((r) => setTimeout(r, 10));
      }
      for (const c of clients) {
        const hit = c.balls.find((b) => b.msg.seq === expectedSeq);
        assert.ok(hit, `client missed seq ${expectedSeq}`);
        maxLatencyMs = Math.max(maxLatencyMs, hit.receivedAt - sentAt);
      }
    }
    assert.ok(maxLatencyMs < 1000, `fan-out latency ${maxLatencyMs}ms exceeded 1s`);

    // Reconnect replay: missing since sends snapshot only (no historical balls)
    const noSinceClient = await openClient(`${wsBase}?matchId=${matchId}`);
    clients.push(noSinceClient);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(noSinceClient.events.filter((e) => e.type === 'snapshot').length, 1);
    assert.equal(noSinceClient.balls.length, 0);

    // Reconnect replay: explicit since=1 must receive every ball from seq 2..lastSeq in strict order
    const reconnecting = await openClient(`${wsBase}?matchId=${matchId}&since=1`);
    clients.push(reconnecting);
    const replayDeadline = Date.now() + 2000;
    while (reconnecting.balls.length < lastSim.ball.seq - 1 && Date.now() < replayDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const expectedReplay = Array.from({ length: lastSim.ball.seq - 1 }, (_, i) => i + 2);
    assert.deepEqual(reconnecting.balls.map((b) => b.msg.seq), expectedReplay);

    // REST balls?since=1 matches replay
    res = await fetch(`${base}/api/matches/${matchId}/balls?since=1`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).balls.map((b) => b.seq), expectedReplay);

    // Leaderboard scored accurately for over 1
    res = await fetch(`${base}/api/matches/${matchId}/leaderboard`);
    assert.equal(res.status, 200);
    const lb = (await res.json()).leaderboard;
    assert.equal(lb.length, 1);
    assert.equal(lb[0].totalPoints, scorePrediction('6-10', over1Runs));
    assert.ok(runsToBucket(over1Runs));

    // Prediction after over has started must return 409
    res = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
    });
    assert.equal(res.status, 409);

    // Cycle isolation: GET /predictions/me returns current cycle only; completed match allows next loop 1.1
    res = await fetch(`${base}/api/matches/${matchId}/predictions/me`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).predictions.length, 1);

    await query(`UPDATE matches SET status = 'completed' WHERE id = $1`, [matchId]);
    res = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '11+' }),
    });
    assert.equal(res.status, 201);
    const nextCyclePred = await res.json();
    assert.equal(nextCyclePred.prediction.cycle, lastSim.ball.seq);

    res = await fetch(`${base}/api/matches/${matchId}/predictions/me`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(res.status, 200);
    const meNextCycle = (await res.json()).predictions;
    assert.equal(meNextCycle.length, 1);
    assert.equal(meNextCycle[0].cycle, lastSim.ball.seq);

    // Leaderboard stays on current cycle while completed, then resets when new cycle starts
    res = await fetch(`${base}/api/matches/${matchId}/leaderboard`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).leaderboard[0].totalPoints, scorePrediction('6-10', over1Runs));

    // Post a cycle 0 chat message, then start a new cycle and confirm chat/leaderboard/summaries reset
    res = await fetch(`${base}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Cycle 0 chat' }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).message.cycle, 0);

    await query(
      `UPDATE matches SET status = 'live', current_innings = 1, batting_team = team_a, bowling_team = team_b, cycle_start_seq = $2 WHERE id = $1`,
      [matchId, lastSim.ball.seq]
    );
    invalidateMatchSnapshot(matchId);

    res = await fetch(`${base}/api/matches/${matchId}/leaderboard`);
    assert.equal(res.status, 200);
    const newCycleLb = await res.json();
    assert.equal(newCycleLb.cycle, lastSim.ball.seq);
    // Only the unscored pre-prediction for the new cycle exists (0 pts; no points carried over from cycle 0).
    assert.equal(newCycleLb.leaderboard[0].totalPoints, 0);
    assert.equal(newCycleLb.leaderboard[0].scoredCount, 0);

    res = await fetch(`${base}/api/matches/${matchId}/leaderboard?cycle=previous`);
    assert.equal(res.status, 200);
    const prevLb = await res.json();
    assert.equal(prevLb.cycle, 0);
    assert.equal(prevLb.leaderboard[0].totalPoints, scorePrediction('6-10', over1Runs));

    res = await fetch(`${base}/api/matches/${matchId}/chat`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).messages, []);

    res = await fetch(`${base}/api/matches/${matchId}`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).summaries, []);

    // Restore cycle_start_seq = 0 for the remaining checks in this test
    await query(`UPDATE matches SET cycle_start_seq = 0 WHERE id = $1`, [matchId]);
    invalidateMatchSnapshot(matchId);
    chatRateLimiter.reset();

    // Chat moderation (422) & rate limit (429)
    res = await fetch(`${base}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'shut up idiot' }),
    });
    assert.equal(res.status, 422);

    // Abusive message must NOT be stored in chat history (1 message already exists from Cycle 0 check)
    res = await fetch(`${base}/api/matches/${matchId}/chat`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).messages.length, 1);

    for (let i = 0; i < 4; i++) {
      res = await fetch(`${base}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
        body: JSON.stringify({ text: `Great shot #${i + 1}` }),
      });
      assert.equal(res.status, 201);
    }
    res = await fetch(`${base}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Too fast!' }),
    });
    assert.equal(res.status, 429);

    // Grounded Ask the match + refusal
    res = await fetch(`${base}/api/matches/${matchId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What is the current score?' }),
    });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).answer.includes(`${over1Runs}/`));

    res = await fetch(`${base}/api/matches/${matchId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What is the weather?' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).source, 'refusal');

    // Rate limit on public /ask (10/min -> 11th returns 429)
    for (let i = 0; i < 8; i++) {
      res = await fetch(`${base}/api/matches/${matchId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is the score?' }),
      });
      assert.equal(res.status, 200);
    }
    res = await fetch(`${base}/api/matches/${matchId}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'One more?' }),
    });
    assert.equal(res.status, 429);

    // Rate limit on /auth/login (15/min -> 16th returns 429; 1 login already ran above)
    for (let i = 0; i < 14; i++) {
      res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'missing@example.com', password: 'wrongpassword' }),
      });
      assert.equal(res.status, 401);
    }
    res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'missing@example.com', password: 'wrongpassword' }),
    });
    assert.equal(res.status, 429);
  } finally {
    if (savedLlmKey !== undefined) process.env.LLM_API_KEY = savedLlmKey;
    if (savedAdminEmail !== undefined) process.env.ADMIN_EMAIL = savedAdminEmail;
    else delete process.env.ADMIN_EMAIL;
    for (const c of clients) c.ws.close();
    closeWsHub();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    await query('DELETE FROM matches WHERE id = $1', [matchId]);
    if (createdUserIds.length > 0) {
      await query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]);
    }
    await pool.end();
  }
});
