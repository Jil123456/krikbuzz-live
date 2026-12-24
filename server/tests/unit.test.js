const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');

const db = require('../src/db');
const { attachWsHub, closeWsHub, broadcastBall } = require('../src/ws/hub');
const {
  getCachedMatchSnapshot,
  setCachedMatchSnapshot,
  invalidateMatchSnapshot,
  loadMatchSnapshotSingleFlight,
} = require('../src/services/snapshotCache');
const { computeScoreboard, formatOvers, calcRunRate } = require('../src/services/scoreboard');
const { getCurrentParticipants, pruneOldBalls } = require('../src/services/ballSimulator');
const {
  runsToBucket,
  scorePrediction,
  scoreOverPredictions,
  getNextAllowedPrediction,
  getLeaderboard,
  getPreviousCycle,
} = require('../src/services/predictions');
const { createRateLimiter } = require('../src/services/rateLimit');
const {
  moderateMessage,
  buildFallbackCommentary,
  generateBallCommentary,
  generateAndPersistCommentary,
  COMMENTARY_TIMEOUT_MS,
  hasOnlyGroundedNumbers,
  preservesNamesAndNumbers,
  buildMatchFacts,
  askTheMatch,
  generateInningsSummary,
  recordInningsSummary,
  getCurrentCycleSummaries,
  setActiveSummaryCycle,
  resetLlmCooldowns,
  getModerationApiKey,
} = require('../src/services/ai');

test('scoreboard counts legal balls only for overs and run rate', () => {
  const match = { team_a: 'IND', team_b: 'AUS', overs_limit: 20, current_innings: 1, cycle_start_seq: 1 };
  const balls = [
    // Previous cycle ball (seq 1 <= cycle_start_seq 1) must be excluded
    {
      seq: 1, innings: 1, over_num: 1, ball_in_over: 1, is_legal: true,
      runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6,
      is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'Old', bowler: 'Old',
    },
    {
      seq: 2, innings: 1, over_num: 1, ball_in_over: 1, is_legal: true,
      runs_off_bat: 4, extras: 0, extra_type: null, total_runs: 4,
      is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc',
    },
    {
      seq: 3, innings: 1, over_num: 1, ball_in_over: 2, is_legal: false,
      runs_off_bat: 0, extras: 1, extra_type: 'wide', total_runs: 1,
      is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc',
    },
    {
      seq: 4, innings: 1, over_num: 1, ball_in_over: 3, is_legal: false,
      runs_off_bat: 2, extras: 1, extra_type: 'noball', total_runs: 3,
      is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc',
    },
    {
      seq: 5, innings: 1, over_num: 1, ball_in_over: 4, is_legal: true,
      runs_off_bat: 0, extras: 0, extra_type: null, total_runs: 0,
      is_wicket: true, wicket_type: 'run out', dismissed_batter: 'R. Sharma', batter: 'R. Sharma', bowler: 'M. Starc',
    },
    {
      seq: 6, innings: 1, over_num: 1, ball_in_over: 5, is_legal: true,
      runs_off_bat: 0, extras: 1, extra_type: 'legbye', total_runs: 1,
      is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'Y. Jaiswal', bowler: 'M. Starc',
    },
  ];

  const sb = computeScoreboard(balls, match);
  assert.equal(sb.runs, 9);
  assert.equal(sb.wickets, 1);
  assert.equal(sb.legalBalls, 3);
  assert.equal(sb.overs, '0.3');
  assert.equal(sb.runRate, 18);
  assert.equal(sb.extras, 3);
  assert.equal(sb.bowlers[0].wickets, 0);
  assert.equal(sb.bowlers[0].runs, 8);
  assert.equal(sb.batters[0].balls, 3);
  assert.equal(sb.batters[0].out, true);
  assert.equal(formatOvers(12), '2.0');
  assert.equal(formatOvers(13), '2.1');
  assert.equal(calcRunRate(10, 0), 0);
  assert.ok(sb.batters[0].strikeRate > 0);
  assert.ok(sb.bowlers[0].economy > 0);
  assert.ok(sb.lastWicket && sb.lastWicket.batter === 'R. Sharma');
  assert.equal(sb.overBreakdown.length, 1);
  assert.equal(sb.overBreakdown[0].runs, 9);
});

test('scoreboard computes target, runsNeeded, and requiredRunRate in 2nd innings', () => {
  const match = { team_a: 'IND', team_b: 'AUS', overs_limit: 2, current_innings: 2, cycle_start_seq: 0 };
  const balls = [
    { seq: 1, innings: 1, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc' },
    { seq: 2, innings: 1, over_num: 1, ball_in_over: 2, is_legal: true, runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc' },
    { seq: 3, innings: 2, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 4, extras: 0, extra_type: null, total_runs: 4, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'T. Head', bowler: 'J. Bumrah' },
  ];
  const sb = computeScoreboard(balls, match);
  assert.equal(sb.target, 13);
  assert.equal(sb.runsNeeded, 9);
  assert.equal(sb.ballsRemaining, 11);
  assert.equal(sb.requiredRunRate, Number(((9 * 6) / 11).toFixed(2)));
});

test('simulator rotates strike on odd runs, wickets, and end of over', () => {
  const start = getCurrentParticipants('IND', 'AUS', []);
  assert.equal(start.batter, 'R. Sharma');
  assert.equal(start.nonStriker, 'Y. Jaiswal');

  // Odd run rotates strike
  const afterSingle = getCurrentParticipants('IND', 'AUS', [
    { is_legal: true, runs_off_bat: 1, extras: 0, extra_type: null, is_wicket: false },
  ]);
  assert.equal(afterSingle.batter, 'Y. Jaiswal');

  // Wicket brings in #3 (V. Kohli)
  const afterWicket = getCurrentParticipants('IND', 'AUS', [
    { is_legal: true, runs_off_bat: 0, extras: 0, extra_type: null, is_wicket: true },
  ]);
  assert.equal(afterWicket.batter, 'V. Kohli');
  assert.equal(afterWicket.nonStriker, 'Y. Jaiswal');

  // 6 legal dot balls swap strike at end of over and change bowler
  const sixDots = Array.from({ length: 6 }, () => ({
    is_legal: true, runs_off_bat: 0, extras: 0, extra_type: null, is_wicket: false,
  }));
  const nextOver = getCurrentParticipants('IND', 'AUS', sixDots);
  assert.equal(nextOver.batter, 'Y. Jaiswal');
  assert.notEqual(nextOver.bowler, start.bowler);
});

test('predictions bucket mapping and 10/3/0 scoring matrix', () => {
  assert.equal(runsToBucket(0), '0-5');
  assert.equal(runsToBucket(5), '0-5');
  assert.equal(runsToBucket(6), '6-10');
  assert.equal(runsToBucket(10), '6-10');
  assert.equal(runsToBucket(11), '11+');
  assert.equal(runsToBucket(24), '11+');

  assert.equal(scorePrediction('0-5', 4), 10);
  assert.equal(scorePrediction('0-5', 8), 3);
  assert.equal(scorePrediction('0-5', 14), 0);

  assert.equal(scorePrediction('6-10', 3), 3);
  assert.equal(scorePrediction('6-10', 7), 10);
  assert.equal(scorePrediction('6-10', 12), 3);

  assert.equal(scorePrediction('11+', 2), 0);
  assert.equal(scorePrediction('11+', 9), 3);
  assert.equal(scorePrediction('11+', 18), 10);
});

test('scoreOverPredictions scopes scoring strictly to the current cycle', async () => {
  const calls = [];
  const fakeClient = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rowCount: 2 };
    },
  };
  const result = await scoreOverPredictions(fakeClient, 'demo', 240, 1, 2, 8);
  assert.equal(result.scoredCount, 2);
  assert.equal(result.actualBucket, '6-10');
  assert.match(calls[0].sql, /cycle = \$2/);
  assert.deepEqual(calls[0].params, ['demo', 240, 1, 2, '6-10']);
});

test('getNextAllowedPrediction enforces next over, innings transition, and completed loop', () => {
  // No balls yet -> innings 1 over 1
  assert.deepEqual(
    getNextAllowedPrediction({ status: 'live', overs_limit: 20, current_innings: 1, cycle_start_seq: 10 }, 0, 10),
    { innings: 1, over: 1, cycle: 10 }
  );
  // Ball bowled in over 3 -> only over 4 allowed
  assert.deepEqual(
    getNextAllowedPrediction({ status: 'live', overs_limit: 20, current_innings: 1, cycle_start_seq: 10 }, 3, 28),
    { innings: 1, over: 4, cycle: 10 }
  );
  // Final over of innings 1 -> innings 2 over 1
  assert.deepEqual(
    getNextAllowedPrediction({ status: 'live', overs_limit: 20, current_innings: 1, cycle_start_seq: 10 }, 20, 130),
    { innings: 2, over: 1, cycle: 10 }
  );
  // Final over of innings 2 while still live -> null (wait for completed)
  assert.equal(
    getNextAllowedPrediction({ status: 'live', overs_limit: 20, current_innings: 2, cycle_start_seq: 10 }, 20, 240),
    null
  );
  // Completed match -> innings 1 over 1 stored under next cycle (MAX(seq))
  assert.deepEqual(
    getNextAllowedPrediction({ status: 'completed', overs_limit: 20, current_innings: 2, cycle_start_seq: 10 }, 20, 250),
    { innings: 1, over: 1, cycle: 250 }
  );
});

test('sliding-window rate limiter enforces 5 requests per 10 seconds', () => {
  const rl = createRateLimiter({ maxRequests: 5, windowMs: 10_000 });
  const t0 = 1_000;
  for (let i = 0; i < 5; i++) {
    assert.equal(rl.check('u1', t0 + i * 100).allowed, true);
  }
  const denied = rl.check('u1', t0 + 600);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterMs > 0);
  assert.equal(rl.check('u2', t0 + 600).allowed, true);
  assert.equal(rl.check('u1', t0 + 10_001).allowed, true);
});

test('moderation filter blocks abuse and allows normal cricket chat', async () => {
  const prevKey = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  try {
    const clean = await moderateMessage('What a cover drive from Kohli!');
    assert.equal(clean.flagged, false);
    const abusive = await moderateMessage('You are such an idiot');
    assert.equal(abusive.flagged, true);
  } finally {
    if (prevKey !== undefined) process.env.LLM_API_KEY = prevKey;
  }
});

test('AI grounding guardrail rejects numbers missing from stored match facts', () => {
  const match = { id: 'demo', title: 'IND vs AUS', team_a: 'IND', team_b: 'AUS', status: 'live', overs_limit: 20, current_innings: 1, cycle_start_seq: 0 };
  const balls = [
    {
      seq: 1, match_id: 'demo', innings: 1, over_num: 1, ball_in_over: 1, is_legal: true,
      runs_off_bat: 4, extras: 0, extra_type: null, total_runs: 4,
      is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc',
    },
  ];
  const facts = buildMatchFacts(match, balls);
  assert.equal(hasOnlyGroundedNumbers('R. Sharma has scored 4 runs off 1 ball.', facts), true);
  assert.equal(hasOnlyGroundedNumbers('R. Sharma has scored 73 runs off 29 balls.', facts), false);
});

test('G2 innings summary returns 3 grounded highlights', async () => {
  const prevKey = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  try {
    const match = { id: 'demo', title: 'IND vs AUS', team_a: 'IND', team_b: 'AUS', status: 'live', overs_limit: 2, current_innings: 2, cycle_start_seq: 0 };
    const balls = [
      { seq: 1, match_id: 'demo', innings: 1, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc' },
      { seq: 2, match_id: 'demo', innings: 1, over_num: 1, ball_in_over: 2, is_legal: true, runs_off_bat: 0, extras: 0, extra_type: null, total_runs: 0, is_wicket: true, wicket_type: 'bowled', dismissed_batter: 'R. Sharma', batter: 'R. Sharma', bowler: 'M. Starc' },
    ];
    const summary = await generateInningsSummary(match, 1, balls);
    assert.equal(summary.type, 'summary');
    assert.equal(summary.innings, 1);
    assert.equal(summary.runs, 6);
    assert.equal(summary.wickets, 1);
    assert.equal(summary.highlights.length, 3);
    assert.ok(summary.highlights[0].includes('6/1'));
    assert.ok(summary.highlights[1].includes('R. Sharma'));
    assert.ok(summary.highlights[2].includes('M. Starc'));
  } finally {
    if (prevKey !== undefined) process.env.LLM_API_KEY = prevKey;
  }
});

test('Ask the match handles "who win the match" accurately for live and completed matches', async () => {
  const prevKey = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  try {
    const balls = [
      { seq: 1, match_id: 'demo', innings: 1, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc' },
      { seq: 2, match_id: 'demo', innings: 2, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 4, extras: 0, extra_type: null, total_runs: 4, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'T. Head', bowler: 'J. Bumrah' },
    ];
    const liveMatch = { id: 'demo', title: 'IND vs AUS', team_a: 'IND', team_b: 'AUS', status: 'live', overs_limit: 2, current_innings: 2, cycle_start_seq: 0 };
    const liveAns = await askTheMatch('who win the match', liveMatch, balls);
    assert.equal(liveAns.source, 'refusal');
    assert.match(liveAns.answer, /no one has won yet/i);
    assert.match(liveAns.answer, /needing 3 runs from 11 balls/i);

    const chaseAns = await askTheMatch('how many runs needed?', liveMatch, balls);
    assert.equal(chaseAns.source, 'deterministic');
    assert.match(chaseAns.answer, /3 runs from 11 balls/i);

    const doneMatch = { ...liveMatch, status: 'completed' };
    const doneAns = await askTheMatch('who won the match?', doneMatch, balls);
    assert.equal(doneAns.source, 'deterministic');
    assert.match(doneAns.answer, /IND won by 2 runs/i);
  } finally {
    if (prevKey !== undefined) process.env.LLM_API_KEY = prevKey;
  }
});

test('Ask the match resolves aliases, checks team lineups, refuses weather, and verifies LLM rephrasing', async () => {
  const prevKey = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  try {
    const match = { id: 'demo', title: 'IND vs AUS', team_a: 'IND', team_b: 'AUS', status: 'live', overs_limit: 20, current_innings: 1, cycle_start_seq: 0 };
    const balls = [
      { seq: 1, match_id: 'demo', innings: 1, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'V. Kohli', bowler: 'M. Starc' },
    ];

    // 1. "how many runs has Virat scored?" -> resolves Virat to V. Kohli
    const virat = await askTheMatch('how many runs has Virat scored?', match, balls);
    assert.equal(virat.source, 'deterministic');
    assert.match(virat.answer, /V\. Kohli/);
    assert.match(virat.answer, /6 runs/);

    // 2. "is Rohit Sharma playing?" -> in IND lineup, hasn't batted/bowled yet
    const rohit = await askTheMatch('is Rohit Sharma playing?', match, balls);
    assert.equal(rohit.source, 'deterministic');
    assert.match(rohit.answer, /Yes, R\. Sharma \(IND\)/);
    assert.match(rohit.answer, /not batted or bowled yet/i);

    // 3. "who is the top scorer?"
    const top = await askTheMatch('who is the top scorer?', match, balls);
    assert.equal(top.source, 'deterministic');
    assert.match(top.answer, /V\. Kohli/);
    assert.match(top.answer, /6 runs/);

    // 4. "what is the weather?"
    const weather = await askTheMatch('what is the weather?', match, balls);
    assert.equal(weather.source, 'refusal');

    // 5. Rephrasing guardrail: accepts valid rephrase, rejects changed number or name
    assert.equal(
      preservesNamesAndNumbers('V. Kohli has scored 6 runs off 1 ball.', 'Right now V. Kohli is on 6 runs from 1 ball.'),
      true
    );
    assert.equal(
      preservesNamesAndNumbers('V. Kohli has scored 6 runs off 1 ball.', 'V. Kohli has scored 9 runs off 1 ball.'),
      false
    );
    assert.equal(
      preservesNamesAndNumbers('V. Kohli has scored 6 runs off 1 ball.', 'R. Sharma has scored 6 runs off 1 ball.'),
      false
    );

    const badRephrase = await askTheMatch('how many runs has Virat scored?', match, balls, {
      llmCaller: async () => 'R. Sharma scored 99 runs off 1 ball.',
    });
    assert.equal(badRephrase.source, 'deterministic');
    assert.match(badRephrase.answer, /V\. Kohli/);
    assert.match(badRephrase.answer, /6 runs/);

    const goodRephrase = await askTheMatch('how many runs has Virat scored?', match, balls, {
      llmCaller: async () => 'Right now, V. Kohli has 6 runs from 1 ball (0 fours, 1 six, not out).',
    });
    assert.equal(goodRephrase.source, 'llm');
  } finally {
    if (prevKey !== undefined) process.env.LLM_API_KEY = prevKey;
  }
});

test('WebSocket skips replay when since is missing/empty and replays cleanly when since is given', async () => {
  const origQuery = db.query;
  const ballRows = [
    { id: 1, match_id: 'demo', seq: 1, innings: 1, over_num: 1, ball_in_over: 1, is_legal: true, runs_off_bat: 4, extras: 0, extra_type: null, total_runs: 4, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc', commentary: null, created_at: new Date() },
    { id: 2, match_id: 'demo', seq: 2, innings: 1, over_num: 1, ball_in_over: 2, is_legal: true, runs_off_bat: 1, extras: 0, extra_type: null, total_runs: 1, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc', commentary: null, created_at: new Date() },
    { id: 3, match_id: 'demo', seq: 3, innings: 1, over_num: 1, ball_in_over: 3, is_legal: true, runs_off_bat: 6, extras: 0, extra_type: null, total_runs: 6, is_wicket: false, wicket_type: null, dismissed_batter: null, batter: 'Y. Jaiswal', bowler: 'M. Starc', commentary: null, created_at: new Date() },
  ];
  const matchRow = {
    id: 'demo', title: 'IND vs AUS', team_a: 'IND', team_b: 'AUS', status: 'live',
    overs_limit: 20, current_innings: 1, batting_team: 'IND', bowling_team: 'AUS',
    cycle_start_seq: 0, created_at: new Date(), updated_at: new Date(),
  };

  let triggerMidReplay = null;
  db.query = async (sql, params) => {
    if (sql.includes('FROM matches')) return { rows: [matchRow] };
    if (sql.includes('seq > $2')) {
      if (triggerMidReplay) {
        const fn = triggerMidReplay;
        triggerMidReplay = null;
        fn();
      }
      return { rows: ballRows.filter((b) => b.seq > Number(params[1])) };
    }
    return { rows: [] };
  };

  invalidateMatchSnapshot('demo');
  const server = http.createServer();
  attachWsHub(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const wsBase = `ws://127.0.0.1:${server.address().port}/ws`;

  const collectMessages = (url, waitMs = 150) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const msgs = [];
      ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
      ws.once('error', reject);
      ws.once('open', () => setTimeout(() => { ws.close(); resolve(msgs); }, waitMs));
    });

  try {
    // 1. Missing since -> snapshot only, NO historical balls
    const missingSince = await collectMessages(`${wsBase}?matchId=demo`);
    assert.equal(missingSince.filter((m) => m.type === 'snapshot').length, 1);
    assert.equal(missingSince.filter((m) => m.type === 'ball').length, 0);

    // 2. Empty since= -> snapshot only, NO historical balls
    const emptySince = await collectMessages(`${wsBase}?matchId=demo&since=`);
    assert.equal(emptySince.filter((m) => m.type === 'snapshot').length, 1);
    assert.equal(emptySince.filter((m) => m.type === 'ball').length, 0);

    // 3. Explicit since=0 -> replays all 3 balls in order
    const replayAll = await collectMessages(`${wsBase}?matchId=demo&since=0`);
    assert.deepEqual(replayAll.filter((m) => m.type === 'ball').map((m) => m.seq), [1, 2, 3]);

    // 4. Explicit since=1 with concurrent live ball 3 & 4 arriving during query -> ordered, no dupes
    triggerMidReplay = () => {
      broadcastBall('demo', { type: 'ball', seq: 3 });
      broadcastBall('demo', { type: 'ball', seq: 4 });
    };
    const raceMsgs = await collectMessages(`${wsBase}?matchId=demo&since=1`);
    assert.deepEqual(raceMsgs.filter((m) => m.type === 'ball').map((m) => m.seq), [2, 3, 4]);
  } finally {
    closeWsHub();
    server.close();
    db.query = origQuery;
  }
});

test('moderation has its own cooldown and MODERATION_LLM_API_KEY fallback', async () => {
  const prevMain = process.env.LLM_API_KEY;
  const prevMod = process.env.MODERATION_LLM_API_KEY;
  const origFetch = global.fetch;

  resetLlmCooldowns();
  try {
    process.env.LLM_API_KEY = 'gsk_main_key_123';
    delete process.env.MODERATION_LLM_API_KEY;
    assert.equal(getModerationApiKey(), 'gsk_main_key_123');

    process.env.MODERATION_LLM_API_KEY = 'gsk_mod_key_456';
    assert.equal(getModerationApiKey(), 'gsk_mod_key_456');

    const authHeaders = [];
    global.fetch = async (url, opts) => {
      const auth = opts?.headers?.Authorization || '';
      authHeaders.push(auth);
      // Rate-limit ONLY the main commentary key; moderation key must keep working!
      if (auth.includes('gsk_main_key_123')) {
        return { ok: false, status: 429, text: async () => 'rate limited' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"flagged": true, "reason": "subtle harassment"}' } }],
        }),
      };
    };

    const comm = await generateBallCommentary({
      over: 1, ballInOver: 1, innings: 1, batter: 'V. Kohli', bowler: 'M. Starc',
      runsOffBat: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false, wicketType: null,
      scoreboard: { battingTeam: 'IND', runs: 4, wickets: 0, overs: '0.1' },
    });
    assert.match(comm, /FOUR/);

    // Moderation must NOT be blocked by commentary's 429 cooldown and must use MODERATION_LLM_API_KEY.
    const mod = await moderateMessage('subtle harassment message here');
    assert.equal(mod.flagged, true);
    assert.equal(mod.source, 'llm');
    assert.ok(authHeaders.some((h) => h.includes('gsk_mod_key_456')));
  } finally {
    global.fetch = origFetch;
    resetLlmCooldowns();
    if (prevMain !== undefined) process.env.LLM_API_KEY = prevMain;
    else delete process.env.LLM_API_KEY;
    if (prevMod !== undefined) process.env.MODERATION_LLM_API_KEY = prevMod;
    else delete process.env.MODERATION_LLM_API_KEY;
  }
});

test('signup always creates role "fan" even when ADMIN_EMAIL matches', async () => {
  const origQuery = db.query;
  const origAdminEmail = process.env.ADMIN_EMAIL;
  const origJwtSecret = process.env.JWT_SECRET;
  const authRouter = require('../src/routes/auth');
  const express = require('express');
  const insertedRoles = [];

  process.env.ADMIN_EMAIL = 'boss@example.com';
  process.env.JWT_SECRET = 'test-secret-for-unit-test-only';
  authRouter.signupRateLimiter.reset();

  db.query = async (sql, params) => {
    insertedRoles.push(params[3]);
    return {
      rows: [{ id: 1, email: params[0], name: params[2], role: params[3], created_at: new Date() }],
    };
  };

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Boss', email: 'boss@example.com', password: 'Password123!', role: 'admin' }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.role, 'fan');
    assert.deepEqual(insertedRoles, ['fan']);
  } finally {
    server.closeAllConnections?.();
    server.close();
    db.query = origQuery;
    if (origAdminEmail !== undefined) process.env.ADMIN_EMAIL = origAdminEmail;
    else delete process.env.ADMIN_EMAIL;
    if (origJwtSecret !== undefined) process.env.JWT_SECRET = origJwtSecret;
    else delete process.env.JWT_SECRET;
  }
});

test('50 simultaneous WebSocket connects share one DB load and lose no balls', async () => {
  const origQuery = db.query;
  const matchId = 'sf-50-test';
  invalidateMatchSnapshot(matchId);

  const matchRow = {
    id: matchId, title: 'IND vs AUS', team_a: 'IND', team_b: 'AUS', status: 'live',
    overs_limit: 20, current_innings: 1, batting_team: 'IND', bowling_team: 'AUS',
    cycle_start_seq: 0, created_at: new Date(), updated_at: new Date(),
  };
  const ballRows = [
    {
      id: 1, match_id: matchId, seq: 1, innings: 1, over_num: 1, ball_in_over: 1, is_legal: true,
      runs_off_bat: 1, extras: 0, extra_type: null, total_runs: 1, is_wicket: false,
      wicket_type: null, dismissed_batter: null, batter: 'R. Sharma', bowler: 'M. Starc',
      commentary: 'Single.', created_at: new Date(),
    },
    {
      id: 2, match_id: matchId, seq: 2, innings: 1, over_num: 1, ball_in_over: 2, is_legal: true,
      runs_off_bat: 4, extras: 0, extra_type: null, total_runs: 4, is_wicket: false,
      wicket_type: null, dismissed_batter: null, batter: 'V. Kohli', bowler: 'M. Starc',
      commentary: 'Four!', created_at: new Date(),
    },
  ];

  let matchQueries = 0;
  let ballQueries = 0;
  let resolveDbLoad;
  const dbLoadStarted = new Promise((r) => {
    resolveDbLoad = r;
  });

  db.query = async (sql) => {
    if (sql.includes('FROM matches')) {
      matchQueries += 1;
      await new Promise((r) => setTimeout(r, 80));
      return { rows: [matchRow] };
    }
    if (sql.includes('FROM balls')) {
      ballQueries += 1;
      resolveDbLoad();
      await new Promise((r) => setTimeout(r, 80));
      return { rows: ballRows };
    }
    return { rows: [] };
  };

  const server = http.createServer();
  attachWsHub(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const wsUrl = `ws://127.0.0.1:${server.address().port}/ws?matchId=${matchId}`;

  const clientRecords = [];
  const openOne = () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const msgs = [];
      ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
      ws.once('error', reject);
      ws.once('open', () => resolve({ ws, msgs }));
    });

  try {
    // Open 50 WebSocket clients simultaneously against an empty cache.
    const opened = await Promise.all(Array.from({ length: 50 }, openOne));
    clientRecords.push(...opened);

    // Wait until the single DB load is actively running, then broadcast live balls 3 & 4.
    await dbLoadStarted;
    broadcastBall(matchId, { type: 'ball', seq: 3, totalRuns: 2 });
    broadcastBall(matchId, { type: 'ball', seq: 4, totalRuns: 6 });

    // Wait for every client to receive its snapshot + both buffered live balls.
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !clientRecords.every(
        (c) =>
          c.msgs.some((m) => m.type === 'snapshot') &&
          c.msgs.filter((m) => m.type === 'ball').length === 2
      )
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(matchQueries, 1, 'expected exactly 1 matches DB query for 50 concurrent connects');
    assert.equal(ballQueries, 1, 'expected exactly 1 balls DB query for 50 concurrent connects');

    for (const [idx, c] of clientRecords.entries()) {
      const snapshots = c.msgs.filter((m) => m.type === 'snapshot');
      assert.equal(snapshots.length, 1, `client #${idx} should get 1 snapshot`);
      assert.equal(snapshots[0].scoreboard.lastSeq, 2);
      assert.deepEqual(
        c.msgs.filter((m) => m.type === 'ball').map((m) => m.seq),
        [3, 4],
        `client #${idx} lost or duplicated buffered balls`
      );
      // Snapshot must arrive before buffered live balls.
      const snapIdx = c.msgs.findIndex((m) => m.type === 'snapshot');
      const firstBallIdx = c.msgs.findIndex((m) => m.type === 'ball');
      assert.ok(snapIdx < firstBallIdx, `client #${idx} received ball before snapshot`);
    }
  } finally {
    for (const c of clientRecords) c.ws.close();
    closeWsHub();
    server.close();
    db.query = origQuery;
    invalidateMatchSnapshot(matchId);
  }
});

test('snapshotCache prevents slow loads from overwriting newer data and clears failed in-flight loads', async () => {
  const matchId = 'sf-race-test';
  invalidateMatchSnapshot(matchId);

  // 1. Slow load completes AFTER a newer authoritative cache write -> newer data must win.
  let finishSlow;
  let markSlowStarted;
  const slowStarted = new Promise((r) => { markSlowStarted = r; });
  const slowPromise = loadMatchSnapshotSingleFlight(
    matchId,
    () =>
      new Promise((resolve) => {
        finishSlow = () => resolve({ match: { id: matchId }, scoreboard: { lastSeq: 1 }, recentBalls: [] });
        markSlowStarted();
      })
  );
  await slowStarted;

  // Newer ball commits while slow load is still in flight.
  setCachedMatchSnapshot(matchId, { match: { id: matchId }, scoreboard: { lastSeq: 5 }, recentBalls: [] });
  finishSlow();
  await slowPromise;
  assert.equal(getCachedMatchSnapshot(matchId).scoreboard.lastSeq, 5);

  // 2. Slow load completes AFTER invalidateMatchSnapshot -> must NOT re-populate cache.
  invalidateMatchSnapshot(matchId);
  let finishStale;
  let markStaleStarted;
  const staleStarted = new Promise((r) => { markStaleStarted = r; });
  const stalePromise = loadMatchSnapshotSingleFlight(
    matchId,
    () =>
      new Promise((resolve) => {
        finishStale = () => resolve({ match: { id: matchId }, scoreboard: { lastSeq: 5 }, recentBalls: [] });
        markStaleStarted();
      })
  );
  await staleStarted;
  invalidateMatchSnapshot(matchId);
  finishStale();
  await stalePromise;
  assert.equal(getCachedMatchSnapshot(matchId), null);

  // 3. Failure clears in-flight promise so the next caller retries fresh.
  let attempts = 0;
  await assert.rejects(
    loadMatchSnapshotSingleFlight(matchId, async () => {
      attempts += 1;
      throw new Error('temporary db error');
    }),
    /temporary db error/
  );
  const recovered = await loadMatchSnapshotSingleFlight(matchId, async () => {
    attempts += 1;
    return { match: { id: matchId }, scoreboard: { lastSeq: 6 }, recentBalls: [] };
  });
  assert.equal(attempts, 2);
  assert.equal(recovered.scoreboard.lastSeq, 6);
  invalidateMatchSnapshot(matchId);
});

test('new cycle resets chat, leaderboard, and innings summaries while preserving previous cycle', async () => {
  const origQuery = db.query;
  const origJwtSecret = process.env.JWT_SECRET;
  const express = require('express');
  const { signToken } = require('../src/middleware/auth');
  const chatRouter = require('../src/routes/chat');
  process.env.JWT_SECRET = 'test-secret-for-cycle-isolation';
  chatRouter.chatRateLimiter.reset();

  const matchId = 'cycle-reset-demo';
  let currentCycle = 0;
  const chatRows = [];
  const predictionRows = [
    { user_id: 1, name: 'Jil', cycle: 0, points_awarded: 10 },
    { user_id: 2, name: 'Rahul', cycle: 0, points_awarded: 3 },
  ];

  db.query = async (sql, params) => {
    if (sql.includes('SELECT id, cycle_start_seq FROM matches')) {
      return { rows: [{ id: matchId, cycle_start_seq: currentCycle }] };
    }
    if (sql.includes('SELECT cycle_start_seq FROM matches')) {
      return { rows: [{ cycle_start_seq: currentCycle }] };
    }
    if (sql.includes('INSERT INTO chat_messages')) {
      const row = {
        id: chatRows.length + 1,
        match_id: params[0],
        user_id: params[1],
        user_name: params[2],
        cycle: Number(params[3]),
        text: params[4],
        created_at: new Date(),
      };
      chatRows.push(row);
      return { rows: [row] };
    }
    if (sql.includes('FROM chat_messages')) {
      const cycle = Number(params[1]);
      return { rows: chatRows.filter((r) => r.match_id === params[0] && r.cycle === cycle) };
    }
    if (sql.includes('MAX(cycle)')) {
      const before = Number(params[1]);
      const prev = predictionRows
        .filter((r) => r.cycle < before)
        .reduce((max, r) => (max === null || r.cycle > max ? r.cycle : max), null);
      return { rows: [{ prev_cycle: prev }] };
    }
    if (sql.includes('FROM predictions p')) {
      const cycle = Number(params[1]);
      const grouped = new Map();
      for (const r of predictionRows) {
        if (r.cycle !== cycle) continue;
        if (!grouped.has(r.user_id)) {
          grouped.set(r.user_id, {
            user_id: r.user_id,
            name: r.name,
            total_points: 0,
            predictions_count: 0,
            scored_count: 0,
            exact_hits: 0,
            adjacent_hits: 0,
          });
        }
        const entry = grouped.get(r.user_id);
        entry.total_points += r.points_awarded;
        entry.predictions_count += 1;
        entry.scored_count += 1;
        if (r.points_awarded === 10) entry.exact_hits += 1;
        if (r.points_awarded === 3) entry.adjacent_hits += 1;
      }
      return {
        rows: Array.from(grouped.values()).sort((a, b) => b.total_points - a.total_points),
      };
    }
    return { rows: [] };
  };

  const app = express();
  app.use(express.json());
  app.use('/api/matches/:id', chatRouter);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/matches/${matchId}`;
  const fanToken = signToken({ id: 1, email: 'jil@example.com', name: 'Jil', role: 'fan' });

  try {
    // Cycle 0 has chat message, leaderboard points, and an innings summary.
    let res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Cycle 0 banter!' }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).message.cycle, 0);

    res = await fetch(`${base}/chat`);
    assert.equal((await res.json()).messages.length, 1);
    assert.equal((await getLeaderboard(matchId)).length, 2);

    recordInningsSummary(matchId, 0, { type: 'summary', cycle: 0, innings: 1, highlights: ['a', 'b', 'c'] });
    assert.equal(getCurrentCycleSummaries(matchId, 0).length, 1);

    // Start a new cycle (e.g. demo match loops at seq = 12). Old rows are NOT deleted.
    currentCycle = 12;
    setActiveSummaryCycle(matchId, 12);

    // Chat, leaderboard, and innings summaries must all be empty for the new cycle.
    res = await fetch(`${base}/chat`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).messages, []);
    assert.equal(chatRows.length, 1, 'old chat messages must not be deleted');

    assert.deepEqual(await getLeaderboard(matchId), []);
    assert.deepEqual(getCurrentCycleSummaries(matchId, 12), []);

    // A late summary arriving for cycle 0 must be ignored in cycle 12.
    recordInningsSummary(matchId, 0, { type: 'summary', cycle: 0, innings: 2, highlights: ['x', 'y', 'z'] });
    assert.deepEqual(getCurrentCycleSummaries(matchId, 12), []);

    // Previous match leaderboard still returns cycle 0's final standings.
    const prevCycle = await getPreviousCycle(matchId, 12);
    assert.equal(prevCycle, 0);
    const prevBoard = await getLeaderboard(matchId, prevCycle);
    assert.equal(prevBoard.length, 2);
    assert.equal(prevBoard[0].name, 'Jil');
    assert.equal(prevBoard[0].totalPoints, 10);
  } finally {
    server.closeAllConnections?.();
    server.close();
    db.query = origQuery;
    if (origJwtSecret !== undefined) process.env.JWT_SECRET = origJwtSecret;
    else delete process.env.JWT_SECRET;
  }
});

test('instant template commentary builds from ball data and handles slow/failing/stale LLM safely', async () => {
  const origQuery = db.query;
  const origFetch = global.fetch;
  const prevKey = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = 'gsk_comm_test_key';
  resetLlmCooldowns();

  // 1. Template lines built purely from the ball's own data (no scoreboard needed)
  assert.match(
    buildFallbackCommentary({ over: 1, ballInOver: 1, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false }),
    /FOUR! V\. Kohli punches M\. Starc/
  );
  assert.match(
    buildFallbackCommentary({ over: 1, ballInOver: 2, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extras: 1, extraType: 'wide', totalRuns: 1, isWicket: false }),
    /Wide from M\. Starc to V\. Kohli/
  );
  assert.match(
    buildFallbackCommentary({ over: 1, ballInOver: 3, batter: 'V. Kohli', bowler: 'M\. Starc', runsOffBat: 0, extras: 0, extraType: null, totalRuns: 0, isWicket: true, wicketType: 'bowled', dismissedBatter: 'V. Kohli' }),
    /WICKET.*M\. Starc dismisses V\. Kohli \(bowled\)/
  );

  const legBye2 = buildFallbackCommentary({ over: 2, ballInOver: 1, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extras: 2, extraType: 'legbye', totalRuns: 2, isWicket: false });
  assert.match(legBye2, /2 leg byes/);
  assert.doesNotMatch(legBye2, /takes/i);
  const legBye1 = buildFallbackCommentary({ over: 2, ballInOver: 2, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extras: 1, extraType: 'legbye', totalRuns: 1, isWicket: false });
  assert.match(legBye1, /1 leg bye\b/);
  assert.doesNotMatch(legBye1, /takes/i);
  const bye2 = buildFallbackCommentary({ over: 2, ballInOver: 3, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extras: 2, extraType: 'bye', totalRuns: 2, isWicket: false });
  assert.match(bye2, /2 byes/);
  assert.doesNotMatch(bye2, /takes/i);
  const bye1 = buildFallbackCommentary({ over: 2, ballInOver: 4, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extras: 1, extraType: 'bye', totalRuns: 1, isWicket: false });
  assert.match(bye1, /1 bye\b/);
  assert.doesNotMatch(bye1, /takes/i);

  const dbUpdates = [];
  db.query = async (sql, params) => {
    if (sql.includes('UPDATE balls SET commentary')) {
      dbUpdates.push({ matchId: params[0], seq: params[1], commentary: params[2] });
    }
    return { rows: [] };
  };

  try {
    assert.equal(COMMENTARY_TIMEOUT_MS, 2000);

    // 2. Failing LLM keeps the template (no DB overwrite)
    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    const failRes = await generateAndPersistCommentary(
      'comm-test',
      { seq: 1, over: 1, ballInOver: 1, innings: 1, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false, commentary: 'Template line 1' },
      { skipThrottle: true }
    );
    assert.equal(failRes.upgraded, false);
    assert.equal(failRes.commentary, 'Template line 1');
    assert.equal(dbUpdates.length, 0);

    // 3. Slow LLM (>2s) times out cleanly and keeps the template
    const started = Date.now();
    global.fetch = async () => new Promise(() => {}); // stalls forever, ignoring AbortSignal
    const slowRes = await generateAndPersistCommentary(
      'comm-test',
      { seq: 2, over: 1, ballInOver: 2, innings: 1, batter: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 6, extras: 0, extraType: null, totalRuns: 6, isWicket: false, commentary: 'Template line 2' },
      { skipThrottle: true }
    );
    const elapsed = Date.now() - started;
    assert.equal(slowRes.upgraded, false);
    assert.equal(slowRes.commentary, 'Template line 2');
    assert.ok(elapsed >= 1900 && elapsed < 3500, `expected ~2s timeout, got ${elapsed}ms`);
    assert.equal(dbUpdates.length, 0);

    // 4. Stale / overlapping balls are skipped and late AI result is dropped (no queue builds up)
    let llmCalls = 0;
    let finishSlowBall10;
    global.fetch = async () => {
      llmCalls += 1;
      return new Promise((resolve) => {
        finishSlowBall10 = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ message: { content: 'AI line for stale ball 10!' } }] }),
          });
      });
    };

    const p10 = generateAndPersistCommentary(
      'comm-test',
      { seq: 10, over: 2, ballInOver: 4, innings: 1, batter: 'R. Sharma', bowler: 'P. Cummins', runsOffBat: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false, commentary: 'Template 10' },
      { skipThrottle: true, timeoutMs: 2000 }
    );
    // Let setImmediate fire so ball 10 enters fetch
    await new Promise((r) => setTimeout(r, 20));
    // Ball 11 arrives while ball 10 is still waiting on the LLM -> must skip (no queue)
    const p11 = await generateAndPersistCommentary(
      'comm-test',
      { seq: 11, over: 2, ballInOver: 5, innings: 1, batter: 'R. Sharma', bowler: 'P. Cummins', runsOffBat: 1, extras: 0, extraType: null, totalRuns: 1, isWicket: false, commentary: 'Template 11' },
      { skipThrottle: true, timeoutMs: 2000 }
    );
    assert.equal(p11.upgraded, false);
    assert.equal(p11.reason, 'skipped_busy');
    assert.equal(llmCalls, 1, 'LLM must not be queued for overlapping ball 11');

    // Now ball 10's LLM finishes after ball 11 already arrived -> drop stale result!
    finishSlowBall10();
    const res10 = await p10;
    assert.equal(res10.upgraded, false);
    assert.equal(res10.reason, 'stale_after_call');
    assert.equal(dbUpdates.length, 0);

    // 5. Fast successful LLM for the latest ball upgrades DB once
    global.fetch = async () => {
      llmCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'Cracking drive through extra cover!' } }] }),
      };
    };
    const okRes = await generateAndPersistCommentary(
      'comm-test',
      { seq: 12, over: 2, ballInOver: 6, innings: 1, batter: 'R. Sharma', bowler: 'P. Cummins', runsOffBat: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false, commentary: 'Template 12' },
      { skipThrottle: true, timeoutMs: 2000 }
    );
    assert.equal(okRes.upgraded, true);
    assert.equal(okRes.commentary, 'Cracking drive through extra cover!');
    assert.equal(llmCalls, 2);
    assert.equal(dbUpdates.length, 1);
    assert.equal(dbUpdates[0].seq, 12);
    assert.equal(dbUpdates[0].commentary, 'Cracking drive through extra cover!');

    // 6. LLM returning JSON wrapper {"text": "..."} is cleanly unwrapped to plain text
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '{"text": "Driven brilliantly for four runs!"}' } }],
      }),
    });
    const jsonRes = await generateAndPersistCommentary(
      'comm-test',
      { seq: 13, over: 3, ballInOver: 1, innings: 1, batter: 'D. Warner', bowler: 'J. Bumrah', runsOffBat: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false, commentary: 'Template 13' },
      { skipThrottle: true, timeoutMs: 2000 }
    );
    assert.equal(jsonRes.upgraded, true);
    assert.equal(jsonRes.commentary, 'Driven brilliantly for four runs!');
    assert.equal(dbUpdates.length, 2);
    assert.equal(dbUpdates[1].commentary, 'Driven brilliantly for four runs!');
  } finally {
    global.fetch = origFetch;
    db.query = origQuery;
    resetLlmCooldowns();
    if (prevKey !== undefined) process.env.LLM_API_KEY = prevKey;
    else delete process.env.LLM_API_KEY;
  }
});

test('pruneOldBalls deletes only archived balls beyond retention window', async () => {
  const origQuery = db.query;
  const calls = [];
  db.query = async (sql, params) => {
    calls.push({ sql, params });
    return { rowCount: 250 };
  };

  try {
    // Below retention window -> no DELETE executed
    const skip1 = await pruneOldBalls('demo', 4000, 5000);
    assert.deepEqual(skip1, { deleted: 0, cutoffSeq: 0 });
    assert.equal(calls.length, 0);

    // Retention disabled (0) -> no DELETE executed
    const skip2 = await pruneOldBalls('demo', 20000, 0);
    assert.deepEqual(skip2, { deleted: 0, cutoffSeq: 0 });
    assert.equal(calls.length, 0);

    // Above retention window -> deletes strictly seq <= cycleStartSeq - maxRetained
    const pruned = await pruneOldBalls('demo', 12000, 5000);
    assert.deepEqual(pruned, { deleted: 250, cutoffSeq: 7000 });
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /DELETE FROM balls WHERE match_id = \$1 AND seq <= \$2/);
    assert.deepEqual(calls[0].params, ['demo', 7000]);
  } finally {
    db.query = origQuery;
  }
});
