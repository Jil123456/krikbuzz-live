const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');

const app = require('../src/index');
const { pool, query } = require('../src/db');
const { attachWsHub, closeWsHub } = require('../src/ws/hub');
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

test('full API and WebSocket contract against Postgres', async () => {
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
  delete process.env.LLM_API_KEY;

  try {
    // Health & helmet security headers
    let res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.deepEqual(await res.json(), { status: 'ok' });

    // Auth signup (attempt role spoofing) & login
    const fanEmail = `contract-fan-${ts}@example.com`;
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

    // Predictions before over 1 starts
    res = await fetch(`${base}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(res.status, 201);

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

    // Reconnect replay: must receive every ball from seq 2..lastSeq in strict order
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

    // Chat moderation (422) & rate limit (429)
    res = await fetch(`${base}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'shut up idiot' }),
    });
    assert.equal(res.status, 422);

    // Abusive message must NOT be stored in chat history
    res = await fetch(`${base}/api/matches/${matchId}/chat`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).messages.length, 0);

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
