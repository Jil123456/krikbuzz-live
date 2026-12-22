const db = require('../db');
const { broadcastEvent } = require('../ws/hub');
const { computeScoreboard } = require('./scoreboard');
const { invalidateMatchSnapshot } = require('./snapshotCache');
const {
  getAllPlayersForMatch,
  resolvePlayerFromQuestion,
  getAllKnownShortNames,
  FULL_NAME_MAP,
} = require('./lineups');

const LLM_TIMEOUT_MS = 8000;
const COMMENTARY_TIMEOUT_MS = 2000;
const COMMENTARY_MIN_INTERVAL_MS = Number(process.env.COMMENTARY_MIN_INTERVAL_MS) || 10_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

let lastCommentaryLlmAt = 0;
let llmCooldownUntil = 0;
let moderationCooldownUntil = 0;
// Track latest seq & in-flight commentary per match so slow LLM calls never queue up or overwrite newer balls.
const latestCommentarySeq = new Map(); // matchId -> number
const inFlightCommentary = new Set(); // matchId

function resetLlmCooldowns() {
  lastCommentaryLlmAt = 0;
  llmCooldownUntil = 0;
  moderationCooldownUntil = 0;
  latestCommentarySeq.clear();
  inFlightCommentary.clear();
}

function getModerationApiKey() {
  return (process.env.MODERATION_LLM_API_KEY || process.env.LLM_API_KEY || '').trim();
}

// Fast local abuse / slur / harassment / threat filter (runs before any LLM call).
const ABUSE_PATTERNS = [
  /\b(idiot|moron|stupid|loser|scumbag|trash|dumbass|bastard|asshole|bitch|bullshit|fuck(?:ing|er|ed)?|shit(?:ty)?|dick|cunt|slut|whore|retard(?:ed)?)\b/i,
  /\b(kill\s+(?:yourself|you|him|her|them)|go\s+die|kys|i\s+will\s+hurt\s+you)\b/i,
  /\b(hate\s+all|subhuman|terrorist)\b/i,
  /\b(madarchod|behenchod|bhosdike|chutiya|gaandu|harami|randi|bc\b|mc\b)\b/i,
];

// Questions that cannot be answered from stored ball-by-ball match data.
const UNANSWERABLE_PATTERNS = [
  /\b(weather|rain|temperature|humidity|forecast|wind|pitch\s+report|dew)\b/i,
  /\b(toss|won\s+the\s+toss|elected\s+to)\b/i,
  /\b(crowd|attendance|spectators|stadium|venue|city|capacity|ticket)\b/i,
  /\b(umpire|referee|commentator|coach|captain|owner|sponsor|broadcast|channel)\b/i,
  /\b(age|birthday|wife|net\s+worth|salary|career|test\s+average|odi|ipl|world\s+cup\s+history|injury)\b/i,
  /\b(predict|prediction\s+for\s+match|win\s+probability|chances\s+of\s+winning|going\s+to\s+win|next\s+ball|final\s+score)\b/i,
  /\b(recipe|president|prime\s+minister|movie|capital\s+of|stock\s+price|bitcoin)\b/i,
];

const WINNER_QUESTION_RE = /\b(who\s+(?:will\s+|is\s+going\s+to\s+|won|win|wins|is\s+winning|has\s+won)|winner|match\s+result|who\s+beat)\b/i;

function detectProvider(apiKey) {
  const explicit = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (apiKey.startsWith('AIza') || apiKey.startsWith('AQ.')) return 'gemini';
  if (apiKey.startsWith('gsk_')) return 'groq';
  if (apiKey.startsWith('sk-or-')) return 'openrouter';
  return 'openai';
}

async function callLlm(
  systemPrompt,
  userPrompt,
  { maxTokens = 160, temperature = 0.2, purpose = 'general', timeoutMs = LLM_TIMEOUT_MS } = {}
) {
  const isModeration = purpose === 'moderation';
  const apiKey = isModeration
    ? getModerationApiKey()
    : (process.env.LLM_API_KEY || '').trim();
  if (!apiKey) return null;

  const cooldownUntil = isModeration ? moderationCooldownUntil : llmCooldownUntil;
  if (Date.now() < cooldownUntil) return null;

  const setCooldown = (until) => {
    if (isModeration) {
      moderationCooldownUntil = until;
    } else {
      llmCooldownUntil = until;
    }
  };

  const provider = isModeration
    ? (process.env.MODERATION_LLM_PROVIDER || '').trim().toLowerCase() || detectProvider(apiKey)
    : detectProvider(apiKey);
  const signal = AbortSignal.timeout(timeoutMs);

  if (provider === 'gemini') {
    const model = isModeration
      ? process.env.MODERATION_LLM_MODEL || process.env.LLM_MODEL || 'gemini-flash-lite-latest'
      : process.env.LLM_MODEL || 'gemini-flash-lite-latest';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature },
      }),
    });
    if (!res.ok) {
      if (res.status === 429) {
        setCooldown(Date.now() + RATE_LIMIT_COOLDOWN_MS);
        console.warn(`Gemini ${isModeration ? 'moderation ' : ''}rate limit (429): pausing for ${RATE_LIMIT_COOLDOWN_MS / 1000}s and using grounded fallbacks.`);
      }
      throw new Error(`Gemini API HTTP ${res.status}`);
    }
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
  }

  let baseUrl = isModeration
    ? process.env.MODERATION_LLM_BASE_URL || process.env.LLM_BASE_URL
    : process.env.LLM_BASE_URL;
  let model = isModeration
    ? process.env.MODERATION_LLM_MODEL || process.env.LLM_MODEL
    : process.env.LLM_MODEL;
  if (provider === 'groq') {
    baseUrl = baseUrl || 'https://api.groq.com/openai/v1';
    model = model || 'llama-3.1-8b-instant';
  } else if (provider === 'openrouter') {
    baseUrl = baseUrl || 'https://openrouter.ai/api/v1';
    model = model || 'meta-llama/llama-3.1-8b-instruct:free';
  } else {
    baseUrl = baseUrl || 'https://api.openai.com/v1';
    model = model || 'gpt-4o-mini';
  }

  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    signal,
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) {
    if (res.status === 429) {
      setCooldown(Date.now() + RATE_LIMIT_COOLDOWN_MS);
      console.warn(`${provider} ${isModeration ? 'moderation ' : ''}rate limit (429): pausing for ${RATE_LIMIT_COOLDOWN_MS / 1000}s and using grounded fallbacks.`);
    }
    throw new Error(`${provider} API HTTP ${res.status}`);
  }
  const data = await res.json();
  return data?.choices?.[0]?.message?.content?.trim() || null;
}

// ---------------------------------------------------------------------------
// M5: Chat moderation
// ---------------------------------------------------------------------------

async function moderateMessage(text) {
  const cleaned = typeof text === 'string' ? text.trim() : '';
  if (!cleaned) {
    return { flagged: true, reason: 'Empty message', source: 'local' };
  }

  for (const re of ABUSE_PATTERNS) {
    if (re.test(cleaned)) {
      return {
        flagged: true,
        reason: 'Message contains abusive or harassing language',
        source: 'local',
      };
    }
  }

  // Optional LLM pass for nuanced toxicity using MODERATION_LLM_API_KEY (falls back to LLM_API_KEY).
  if (getModerationApiKey()) {
    try {
      const reply = await callLlm(
        'You are a strict cricket fan chat moderator. Return ONLY valid JSON: {"flagged": true|false, "reason": "short reason"}. Flag insults, abuse, slurs, harassment, threats, hate speech, or spam.',
        cleaned,
        { maxTokens: 60, temperature: 0, purpose: 'moderation' }
      );
      if (reply) {
        const jsonMatch = reply.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.flagged === true) {
            return {
              flagged: true,
              reason: String(parsed.reason || 'Flagged by AI moderator'),
              source: 'llm',
            };
          }
        }
      }
    } catch (err) {
      if (!/HTTP 429/.test(err.message)) {
        console.error('LLM moderation fallback to local result:', err.message);
      }
    }
  }

  return { flagged: false, reason: null, source: 'local' };
}

// ---------------------------------------------------------------------------
// M6a: Non-blocking one-line AI ball commentary
// ---------------------------------------------------------------------------

function formatBallOverLabel(ball) {
  const num = Math.min(6, Math.max(1, Number(ball.ballInOver) || 1));
  const base = `${Number(ball.over) - 1}.${num}`;
  if (ball.extraType === 'wide') return `${base} wd`;
  if (ball.extraType === 'noball') return `${base} nb`;
  return base;
}

function buildFallbackCommentary(ball) {
  const label = formatBallOverLabel(ball);
  const sb = ball.scoreboard;
  const scoreTag = sb ? ` (${sb.battingTeam} ${sb.runs}/${sb.wickets})` : '';

  if (ball.isWicket) {
    if (ball.wicketType === 'run out') {
      return `WICKET at ${label}! ${ball.dismissedBatter || ball.batter} is run out (bowler ${ball.bowler}).${scoreTag}`;
    }
    const how = ball.wicketType ? ` (${ball.wicketType})` : '';
    return `WICKET at ${label}! ${ball.bowler} dismisses ${ball.dismissedBatter || ball.batter}${how}.${scoreTag}`;
  }
  if (ball.extraType === 'wide') {
    return `Wide from ${ball.bowler} to ${ball.batter}, ${ball.totalRuns} extra run(s) added.${scoreTag}`;
  }
  if (ball.extraType === 'noball') {
    return `No-ball by ${ball.bowler}! ${ball.batter} picks up ${ball.runsOffBat} off the bat plus 1 extra.${scoreTag}`;
  }
  if (ball.extraType === 'legbye') {
    const n = Number(ball.extras || ball.totalRuns || 0);
    return `${n} leg bye${n === 1 ? '' : 's'} off ${ball.bowler} at ${label}.${scoreTag}`;
  }
  if (ball.extraType === 'bye') {
    const n = Number(ball.extras || ball.totalRuns || 0);
    return `${n} bye${n === 1 ? '' : 's'} off ${ball.bowler} at ${label}.${scoreTag}`;
  }
  if (ball.runsOffBat === 6) {
    return `SIX! ${ball.batter} launches ${ball.bowler} over the ropes at ${label}.${scoreTag}`;
  }
  if (ball.runsOffBat === 4) {
    return `FOUR! ${ball.batter} punches ${ball.bowler} to the boundary at ${label}.${scoreTag}`;
  }
  if (ball.runsOffBat === 0 && ball.extras === 0) {
    return `Dot ball at ${label}: ${ball.bowler} keeps ${ball.batter} quiet.${scoreTag}`;
  }
  return `${ball.batter} takes ${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'} off ${ball.bowler} at ${label}.${scoreTag}`;
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`LLM timeout after ${ms}ms`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function sanitizeCommentaryLine(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';

  // Strip markdown code fences if the model wrapped its reply.
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // Unwrap JSON objects like {"text": "..."} or {"commentary": "..."}.
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      const extracted = parsed?.text || parsed?.commentary || parsed?.line || parsed?.message || '';
      text = typeof extracted === 'string' ? extracted.trim() : '';
    } catch {
      return '';
    }
  }

  // Collapse whitespace and strip wrapping quotes.
  text = text.replace(/\s+/g, ' ').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }

  // Reject leftover JSON/markup or empty fragments so template commentary stays clean.
  if (text.length < 5 || text.startsWith('{') || text.startsWith('[')) {
    return '';
  }
  return text;
}

async function generateAiCommentaryUpgrade(ball, { timeoutMs = COMMENTARY_TIMEOUT_MS, skipThrottle = false } = {}) {
  const fallback = ball.commentary || buildFallbackCommentary(ball);
  if (!(process.env.LLM_API_KEY || '').trim()) {
    return { commentary: fallback, upgraded: false, reason: 'no_key' };
  }

  // Respect 429 cooldown and throttle routine deliveries so free-tier RPM
  // stays available for key balls (4s/6s/wickets), Ask the match, and moderation.
  const now = Date.now();
  if (now < llmCooldownUntil) {
    return { commentary: fallback, upgraded: false, reason: 'cooldown' };
  }
  if (!skipThrottle) {
    const isKeyBall = ball.isWicket || ball.runsOffBat === 4 || ball.runsOffBat === 6;
    if (!isKeyBall && now - lastCommentaryLlmAt < COMMENTARY_MIN_INTERVAL_MS) {
      return { commentary: fallback, upgraded: false, reason: 'throttled' };
    }
    if (isKeyBall && now - lastCommentaryLlmAt < 4000) {
      return { commentary: fallback, upgraded: false, reason: 'throttled' };
    }
  }
  lastCommentaryLlmAt = now;

  const facts = {
    over: `${ball.over - 1}.${ball.ballInOver}`,
    innings: ball.innings,
    batter: ball.batter,
    bowler: ball.bowler,
    runsOffBat: ball.runsOffBat,
    extras: ball.extras,
    extraType: ball.extraType,
    totalRuns: ball.totalRuns,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType,
    score: ball.scoreboard
      ? `${ball.scoreboard.battingTeam} ${ball.scoreboard.runs}/${ball.scoreboard.wickets} (${ball.scoreboard.overs})`
      : null,
  };

  try {
    const line = await withTimeout(
      callLlm(
        'You are a concise cricket commentator. Reply with plain text ONLY (no JSON, no quotes, no markdown). Write exactly ONE exciting sentence describing ONLY the delivery in the JSON data. Never invent player stats, records, venue details, or events not in the data.',
        JSON.stringify(facts),
        { maxTokens: 60, temperature: 0.4, timeoutMs }
      ),
      timeoutMs
    );
    const cleaned = sanitizeCommentaryLine(line);
    if (!cleaned) {
      return { commentary: fallback, upgraded: false, reason: 'empty' };
    }
    return { commentary: cleaned, upgraded: true, reason: 'llm' };
  } catch (err) {
    if (!/HTTP 429/.test(err.message)) {
      console.error('LLM commentary fallback:', err.message);
    }
    return { commentary: fallback, upgraded: false, reason: 'error' };
  }
}

async function generateBallCommentary(ball) {
  const result = await generateAiCommentaryUpgrade(ball);
  return result.commentary;
}

/**
 * Fire-and-forget commentary upgrader. Never blocks live ball fan-out.
 * - Ball is already saved and broadcast with its instant template line.
 * - Calls the LLM once per ball (never once per fan) with a 2s timeout.
 * - Skips stale/overlapping requests so no backlog of old balls builds up.
 * - Only updates DB and broadcasts if the LLM succeeds AND this ball is still the latest.
 */
function generateAndPersistCommentary(matchId, ballMessage, { timeoutMs = COMMENTARY_TIMEOUT_MS, skipThrottle = false } = {}) {
  const seq = Number(ballMessage.seq);
  const prevLatest = latestCommentarySeq.get(matchId) || 0;
  if (seq > prevLatest) {
    latestCommentarySeq.set(matchId, seq);
  } else if (seq < prevLatest) {
    return Promise.resolve({ upgraded: false, reason: 'stale_before_start' });
  }

  if (inFlightCommentary.has(matchId)) {
    return Promise.resolve({ upgraded: false, reason: 'skipped_busy' });
  }

  inFlightCommentary.add(matchId);
  return new Promise((resolve) => {
    setImmediate(async () => {
      try {
        if (seq < (latestCommentarySeq.get(matchId) || 0)) {
          resolve({ upgraded: false, reason: 'stale_before_call' });
          return;
        }
        const result = await generateAiCommentaryUpgrade(ballMessage, { timeoutMs, skipThrottle });
        if (!result.upgraded) {
          resolve(result);
          return;
        }
        // Drop late AI result if a newer ball arrived while the LLM was responding.
        if (seq < (latestCommentarySeq.get(matchId) || 0)) {
          resolve({ upgraded: false, reason: 'stale_after_call' });
          return;
        }
        await db.query(
          'UPDATE balls SET commentary = $3 WHERE match_id = $1 AND seq = $2',
          [matchId, seq, result.commentary]
        );
        invalidateMatchSnapshot(matchId);
        broadcastEvent(matchId, {
          type: 'commentary',
          matchId,
          seq,
          commentary: result.commentary,
        });
        resolve(result);
      } catch (err) {
        console.error('Async commentary error:', err.message);
        resolve({ upgraded: false, reason: 'error' });
      } finally {
        inFlightCommentary.delete(matchId);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// M6b: Grounded "Ask the match" with numeric guardrail
// ---------------------------------------------------------------------------

function buildMatchFacts(match, rawBalls) {
  const scoreboard = computeScoreboard(rawBalls, match);
  const cycleStartSeq = Number(match.cycle_start_seq ?? match.cycleStartSeq ?? 0);
  const cycleBalls = rawBalls
    .filter((b) => Number(b.seq) > cycleStartSeq)
    .sort((a, b) => Number(a.seq) - Number(b.seq));

  const overTotals = new Map();
  let wides = 0;
  let noBalls = 0;
  let byes = 0;
  let legByes = 0;

  for (const b of cycleBalls) {
    const key = `inn${b.innings}_over${b.over_num}`;
    if (!overTotals.has(key)) {
      overTotals.set(key, { innings: Number(b.innings), over: Number(b.over_num), runs: 0, wickets: 0, balls: 0 });
    }
    const ov = overTotals.get(key);
    ov.runs += Number(b.total_runs);
    if (b.is_wicket) ov.wickets += 1;
    ov.balls += 1;

    if (b.extra_type === 'wide') wides += Number(b.extras);
    if (b.extra_type === 'noball') noBalls += Number(b.extras);
    if (b.extra_type === 'bye') byes += Number(b.extras);
    if (b.extra_type === 'legbye') legByes += Number(b.extras);
  }

  const battersSorted = [...scoreboard.batters].sort(
    (a, b) => b.runs - a.runs || a.balls - b.balls || a.name.localeCompare(b.name)
  );
  const bowlersSorted = [...scoreboard.bowlers].sort(
    (a, b) => b.wickets - a.wickets || a.runs - b.runs || a.name.localeCompare(b.name)
  );
  const mostSixes = [...scoreboard.batters].sort((a, b) => b.sixes - a.sixes || b.runs - a.runs)[0] || null;
  const mostFours = [...scoreboard.batters].sort((a, b) => b.fours - a.fours || b.runs - a.runs)[0] || null;

  let matchResult = null;
  if (match.status === 'completed' && scoreboard.innings1 && scoreboard.innings2) {
    const r1 = scoreboard.innings1.runs;
    const r2 = scoreboard.innings2.runs;
    if (r2 > r1) {
      const wicketsLeft = Math.max(0, 10 - scoreboard.innings2.wickets);
      matchResult = `${scoreboard.innings2.team} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}.`;
    } else if (r1 > r2) {
      const runMargin = r1 - r2;
      matchResult = `${scoreboard.innings1.team} won by ${runMargin} run${runMargin === 1 ? '' : 's'}.`;
    } else {
      matchResult = 'The match ended in a tie.';
    }
  }

  const teamA = match.team_a ?? match.teamA ?? 'IND';
  const teamB = match.team_b ?? match.teamB ?? 'AUS';
  const roster = getAllPlayersForMatch(teamA, teamB);

  // Aggregate per-player batting & bowling across the entire current match cycle
  // (so "how many runs has Virat scored?" works even after innings 1 finishes!).
  const allBattersMap = new Map();
  const allBowlersMap = new Map();
  for (const b of cycleBalls) {
    if (!allBattersMap.has(b.batter)) {
      allBattersMap.set(b.batter, { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
    }
    const bat = allBattersMap.get(b.batter);
    bat.runs += Number(b.runs_off_bat || 0);
    if (b.extra_type !== 'wide') bat.balls += 1;
    if (Number(b.runs_off_bat) === 4) bat.fours += 1;
    if (Number(b.runs_off_bat) === 6) bat.sixes += 1;
    if (b.is_wicket && b.dismissed_batter) {
      if (!allBattersMap.has(b.dismissed_batter)) {
        allBattersMap.set(b.dismissed_batter, {
          name: b.dismissed_batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false,
        });
      }
      allBattersMap.get(b.dismissed_batter).out = true;
    }

    if (!allBowlersMap.has(b.bowler)) {
      allBowlersMap.set(b.bowler, { name: b.bowler, legalBalls: 0, overs: '0.0', runs: 0, wickets: 0 });
    }
    const bowl = allBowlersMap.get(b.bowler);
    if (b.is_legal) bowl.legalBalls += 1;
    const charged = b.extra_type === 'wide' || b.extra_type === 'noball' ? Number(b.extras || 0) : 0;
    bowl.runs += Number(b.runs_off_bat || 0) + charged;
    if (b.is_wicket && b.wicket_type !== 'run out') bowl.wickets += 1;
  }
  for (const bowl of allBowlersMap.values()) {
    bowl.overs = `${Math.floor(bowl.legalBalls / 6)}.${bowl.legalBalls % 6}`;
  }

  return {
    matchId: match.id,
    title: match.title,
    teamA,
    teamB,
    roster,
    status: match.status,
    matchResult,
    totalBallsRecorded: cycleBalls.length,
    currentInnings: scoreboard.innings,
    battingTeam: scoreboard.battingTeam,
    bowlingTeam: scoreboard.bowlingTeam,
    runs: scoreboard.runs,
    wickets: scoreboard.wickets,
    overs: scoreboard.overs,
    oversLimit: scoreboard.oversLimit,
    runRate: scoreboard.runRate,
    extras: scoreboard.extras,
    extrasBreakdown: { wides, noBalls, byes, legByes },
    target: scoreboard.target,
    runsNeeded: scoreboard.runsNeeded,
    ballsRemaining: scoreboard.ballsRemaining,
    requiredRunRate: scoreboard.requiredRunRate,
    fours: scoreboard.innings === 1 ? scoreboard.innings1.fours : scoreboard.innings2.fours,
    sixes: scoreboard.innings === 1 ? scoreboard.innings1.sixes : scoreboard.innings2.sixes,
    topScorer: battersSorted[0] || null,
    topWicketTaker: bowlersSorted[0] && bowlersSorted[0].wickets > 0 ? bowlersSorted[0] : null,
    mostSixes: mostSixes && mostSixes.sixes > 0 ? mostSixes : null,
    mostFours: mostFours && mostFours.fours > 0 ? mostFours : null,
    batters: battersSorted,
    bowlers: bowlersSorted,
    allBatters: Array.from(allBattersMap.values()),
    allBowlers: Array.from(allBowlersMap.values()),
    oversSummary: Array.from(overTotals.values()),
    innings1: scoreboard.innings1,
    innings2: scoreboard.innings2,
    lastBall: scoreboard.lastBall
      ? {
          seq: scoreboard.lastBall.seq,
          innings: scoreboard.lastBall.innings,
          over: scoreboard.lastBall.over,
          ballInOver: scoreboard.lastBall.ballInOver,
          batter: scoreboard.lastBall.batter,
          bowler: scoreboard.lastBall.bowler,
          totalRuns: scoreboard.lastBall.totalRuns,
          runsOffBat: scoreboard.lastBall.runsOffBat,
          extras: scoreboard.lastBall.extras,
          extraType: scoreboard.lastBall.extraType,
          isWicket: scoreboard.lastBall.isWicket,
          wicketType: scoreboard.lastBall.wicketType,
        }
      : null,
  };
}

function collectAllowedNumbers(obj, set = new Set()) {
  if (typeof obj === 'number' && Number.isFinite(obj)) {
    set.add(String(obj));
    if (!Number.isInteger(obj)) {
      set.add(obj.toFixed(1));
      set.add(obj.toFixed(2));
    }
    return set;
  }
  if (typeof obj === 'string') {
    const matches = obj.match(/\d+(?:\.\d+)?/g);
    if (matches) {
      for (const m of matches) set.add(m);
    }
    return set;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectAllowedNumbers(item, set);
    return set;
  }
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj)) collectAllowedNumbers(v, set);
  }
  return set;
}

/**
 * Verifies every standalone numeric token in an LLM answer exists in the stored match facts.
 * Stops hallucinated/invented stats before they reach the user.
 */
function hasOnlyGroundedNumbers(answerText, facts) {
  const allowed = collectAllowedNumbers(facts);
  // Allow common structural words like "1", "2" (innings) or "4"/"6" (boundary labels) only when present in text context;
  // safer: check every number token against allowed + {'1','2','4','6','0'}.
  const tokens = answerText.match(/\d+(?:\.\d+)?/g) || [];
  for (const token of tokens) {
    if (allowed.has(token)) continue;
    return false;
  }
  return true;
}

/**
 * Ensures an LLM rephrasing keeps every number and known player/team name
 * identical to the computed code answer. Rejects any changed, dropped, or added name/number.
 */
function preservesNamesAndNumbers(codeAnswer, candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;

  // 1. Exact multiset match on all numeric tokens
  const origNums = (codeAnswer.match(/\d+(?:\.\d+)?/g) || []).sort();
  const candNums = (trimmed.match(/\d+(?:\.\d+)?/g) || []).sort();
  if (origNums.length !== candNums.length) return false;
  for (let i = 0; i < origNums.length; i++) {
    if (origNums[i] !== candNums[i]) return false;
  }

  // 2. Every known player name mentioned in codeAnswer must remain in candidate,
  //    and no new player name from the lineups may be introduced.
  const knownNames = getAllKnownShortNames();
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const shortName of knownNames) {
    const fullName = FULL_NAME_MAP[shortName] || shortName;
    const surname = fullName.split(/\s+/).slice(-1)[0];
    const inOrig = new RegExp(`(?<![a-z])${escape(shortName)}(?![a-z])`, 'i').test(codeAnswer);
    const inCandShort = new RegExp(`(?<![a-z])${escape(shortName)}(?![a-z])`, 'i').test(trimmed);
    const inCandFull = new RegExp(`(?<![a-z])${escape(fullName)}(?![a-z])`, 'i').test(trimmed);
    const inCandSurname = new RegExp(`(?<![a-z])${escape(surname)}(?![a-z])`, 'i').test(trimmed);
    const inOrigAny =
      inOrig ||
      new RegExp(`(?<![a-z])${escape(fullName)}(?![a-z])`, 'i').test(codeAnswer) ||
      new RegExp(`(?<![a-z])${escape(surname)}(?![a-z])`, 'i').test(codeAnswer);

    if (inOrig && !inCandShort && !inCandFull && !inCandSurname) return false;
    if (!inOrigAny && (inCandShort || inCandFull || inCandSurname)) return false;
  }

  // 3. Preserve team codes mentioned in codeAnswer (IND / AUS)
  for (const code of ['IND', 'AUS']) {
    const re = new RegExp(`\\b${code}\\b`);
    if (re.test(codeAnswer) && !re.test(trimmed)) return false;
    if (!re.test(codeAnswer) && re.test(trimmed)) return false;
  }

  return true;
}

function answerDeterministically(question, facts) {
  const q = question.trim().toLowerCase();

  for (const re of UNANSWERABLE_PATTERNS) {
    if (re.test(q)) {
      return {
        answer: "I can't answer that because the stored match data doesn't include that information.",
        source: 'refusal',
      };
    }
  }

  // "Is X playing?" — answered directly from team lineups even before X bats or bowls.
  const isPlayingMatch = q.match(/\bis\s+([a-z.\s]{2,40}?)\s+playing\b/i);
  if (isPlayingMatch) {
    const resolved = resolvePlayerFromQuestion(isPlayingMatch[1], facts.teamA, facts.teamB);
    if (!resolved) {
      return {
        answer: `No, "${isPlayingMatch[1].trim()}" is not in the stored playing lineups for ${facts.teamA} or ${facts.teamB}.`,
        source: 'deterministic',
      };
    }
    const batStat = facts.allBatters.find((b) => b.name === resolved.name);
    const bowlStat = facts.allBowlers.find((w) => w.name === resolved.name);
    if (batStat || bowlStat) {
      const parts = [];
      if (batStat) parts.push(`${batStat.runs} run${batStat.runs === 1 ? '' : 's'} off ${batStat.balls} ball${batStat.balls === 1 ? '' : 's'}`);
      if (bowlStat) parts.push(`${bowlStat.wickets} wicket${bowlStat.wickets === 1 ? '' : 's'} for ${bowlStat.runs} in ${bowlStat.overs} overs`);
      return {
        answer: `Yes, ${resolved.name} (${resolved.team}) is playing — so far: ${parts.join(', ')}.`,
        source: 'deterministic',
      };
    }
    return {
      answer: `Yes, ${resolved.name} (${resolved.team}) is in the playing lineup, and has not batted or bowled yet.`,
      source: 'deterministic',
    };
  }

  if (facts.totalBallsRecorded === 0) {
    return {
      answer: `No balls have been recorded yet for ${facts.title}, so there are no match stats to report yet.`,
      source: 'deterministic',
    };
  }

  // Winner / result questions (handles "who win the match", "who won", "who will win", etc.)
  if (WINNER_QUESTION_RE.test(q)) {
    if (facts.status === 'completed' && facts.matchResult) {
      return {
        answer: facts.matchResult,
        source: 'deterministic',
      };
    }
    if (facts.currentInnings === 2 && facts.target !== null && facts.runsNeeded !== null) {
      return {
        answer: `No one has won yet — the match is still live, and I can't predict the winner. Right now ${facts.battingTeam} are ${facts.runs}/${facts.wickets} (${facts.overs} ov), needing ${facts.runsNeeded} run${facts.runsNeeded === 1 ? '' : 's'} from ${facts.ballsRemaining} ball${facts.ballsRemaining === 1 ? '' : 's'} to beat ${facts.bowlingTeam} (target ${facts.target}, RRR ${facts.requiredRunRate}).`,
        source: 'refusal',
      };
    }
    return {
      answer: `No one has won yet — the match is still live in innings ${facts.currentInnings}, and I can't predict the winner. ${facts.battingTeam} are currently ${facts.runs}/${facts.wickets} in ${facts.overs} overs (RR ${facts.runRate}).`,
      source: 'refusal',
    };
  }

  // Chase / runs needed / required run rate
  if (/\b(runs?\s+needed|how\s+many\s+.*need|balls?\s+(?:left|remaining)|required\s+run\s*rate|\brrr\b)\b/.test(q)) {
    if (facts.currentInnings === 2 && facts.target !== null) {
      return {
        answer: `${facts.battingTeam} need ${facts.runsNeeded} run${facts.runsNeeded === 1 ? '' : 's'} from ${facts.ballsRemaining} ball${facts.ballsRemaining === 1 ? '' : 's'} to reach the target of ${facts.target} (required run rate: ${facts.requiredRunRate}).`,
        source: 'deterministic',
      };
    }
    return {
      answer: `The match is still in innings 1, so no target or required run rate has been set yet.`,
      source: 'deterministic',
    };
  }

  // Specific player lookup using full-name / first-name / surname alias resolution for both teams
  const matchedPlayer = resolvePlayerFromQuestion(q, facts.teamA, facts.teamB);
  if (matchedPlayer) {
    const wantsBowling = /\b(wicket|wickets|bowl|bowled|bowling|overs?|conced|economy)\b/.test(q);
    const batStat = facts.allBatters.find((b) => b.name === matchedPlayer.name);
    const bowlStat = facts.allBowlers.find((w) => w.name === matchedPlayer.name);

    if (wantsBowling && bowlStat) {
      return {
        answer: `${matchedPlayer.name} has bowled ${bowlStat.overs} overs, conceding ${bowlStat.runs} run${bowlStat.runs === 1 ? '' : 's'} and taking ${bowlStat.wickets} wicket${bowlStat.wickets === 1 ? '' : 's'}.`,
        source: 'deterministic',
      };
    }
    if (batStat) {
      const status = batStat.out ? 'out' : 'not out';
      return {
        answer: `${matchedPlayer.name} has scored ${batStat.runs} run${batStat.runs === 1 ? '' : 's'} off ${batStat.balls} ball${batStat.balls === 1 ? '' : 's'} (${batStat.fours} four${batStat.fours === 1 ? '' : 's'}, ${batStat.sixes} six${batStat.sixes === 1 ? '' : 'es'}, ${status}).`,
        source: 'deterministic',
      };
    }
    if (bowlStat) {
      return {
        answer: `${matchedPlayer.name} has bowled ${bowlStat.overs} overs, conceding ${bowlStat.runs} run${bowlStat.runs === 1 ? '' : 's'} and taking ${bowlStat.wickets} wicket${bowlStat.wickets === 1 ? '' : 's'}.`,
        source: 'deterministic',
      };
    }
    return {
      answer: `${matchedPlayer.name} (${matchedPlayer.team}) is in the playing lineup, and has not batted or bowled yet.`,
      source: 'deterministic',
    };
  }

  // Top scorer / highest run getter
  if (/\b(top\s+scorer|highest\s+scorer|most\s+runs|leading\s+scorer|who\s+scored\s+the\s+most)\b/.test(q)) {
    const top = facts.topScorer;
    if (!top) return { answer: 'No batting data is recorded yet.', source: 'deterministic' };
    return {
      answer: `${top.name} is the top scorer with ${top.runs} run${top.runs === 1 ? '' : 's'} off ${top.balls} ball${top.balls === 1 ? '' : 's'} (${top.fours} fours, ${top.sixes} sixes).`,
      source: 'deterministic',
    };
  }

  // Most sixes / most fours
  if (/\b(most\s+sixes|most\s+6s)\b/.test(q)) {
    if (!facts.mostSixes) return { answer: 'No sixes have been hit in the current innings yet.', source: 'deterministic' };
    return {
      answer: `${facts.mostSixes.name} has hit the most sixes in the current innings (${facts.mostSixes.sixes}).`,
      source: 'deterministic',
    };
  }
  if (/\b(most\s+fours|most\s+4s)\b/.test(q)) {
    if (!facts.mostFours) return { answer: 'No fours have been hit in the current innings yet.', source: 'deterministic' };
    return {
      answer: `${facts.mostFours.name} has hit the most fours in the current innings (${facts.mostFours.fours}).`,
      source: 'deterministic',
    };
  }

  // Top wicket taker / best bowler
  if (/\b(top\s+wicket|most\s+wickets|leading\s+bowler|best\s+bowler|who\s+took\s+the\s+most)\b/.test(q)) {
    if (!facts.topWicketTaker) {
      return { answer: 'No bowler has taken a wicket in the current innings yet.', source: 'deterministic' };
    }
    const tw = facts.topWicketTaker;
    return {
      answer: `${tw.name} leads the wickets in the current innings with ${tw.wickets} wicket${tw.wickets === 1 ? '' : 's'} for ${tw.runs} run${tw.runs === 1 ? '' : 's'} in ${tw.overs} overs.`,
      source: 'deterministic',
    };
  }

  // Last ball
  if (/\b(last\s+ball|latest\s+ball|last\s+delivery|previous\s+ball)\b/.test(q) && facts.lastBall) {
    const lb = facts.lastBall;
    const outcome = lb.isWicket
      ? `a wicket (${lb.wicketType || 'out'})`
      : `${lb.totalRuns} run${lb.totalRuns === 1 ? '' : 's'}${lb.extraType ? ` (${lb.extraType})` : ''}`;
    return {
      answer: `The last ball (seq ${lb.seq}) was bowled by ${lb.bowler} to ${lb.batter} and resulted in ${outcome}.`,
      source: 'deterministic',
    };
  }

  // Extras / boundaries
  if (/\b(extra|extras|wide|wides|no[\s-]?ball|bye|leg[\s-]?bye)\b/.test(q)) {
    const eb = facts.extrasBreakdown;
    return {
      answer: `Extras so far total ${facts.extras} in the current innings (wides: ${eb.wides}, no-balls: ${eb.noBalls}, byes: ${eb.byes}, leg-byes: ${eb.legByes} across the match cycle).`,
      source: 'deterministic',
    };
  }
  if (/\b(boundaries|sixes|fours|4s|6s)\b/.test(q)) {
    return {
      answer: `In innings ${facts.currentInnings}, ${facts.battingTeam} has hit ${facts.fours} four${facts.fours === 1 ? '' : 's'} and ${facts.sixes} six${facts.sixes === 1 ? '' : 'es'}.`,
      source: 'deterministic',
    };
  }

  // Over-specific lookup ("over 2", "2nd over")
  const overMatch = q.match(/\bover\s+(\d+)\b/);
  if (overMatch) {
    const num = Number(overMatch[1]);
    const ov = facts.oversSummary.find((o) => o.innings === facts.currentInnings && o.over === num);
    if (!ov) {
      return {
        answer: `There is no stored ball data for over ${num} of innings ${facts.currentInnings} yet.`,
        source: 'refusal',
      };
    }
    return {
      answer: `In innings ${ov.innings}, over ${ov.over} produced ${ov.runs} run${ov.runs === 1 ? '' : 's'} and ${ov.wickets} wicket${ov.wickets === 1 ? '' : 's'} (${ov.balls} deliveries).`,
      source: 'deterministic',
    };
  }

  // Score / run rate / overs / target / summary
  if (/\b(score|runs|wickets?|overs?|run\s*rate|rrr|target|status|innings|summary|how\s+many)\b/.test(q)) {
    const targetBit = facts.target !== null ? ` Target is ${facts.target}.` : '';
    return {
      answer: `${facts.battingTeam} are ${facts.runs}/${facts.wickets} in ${facts.overs} overs (run rate ${facts.runRate}) in innings ${facts.currentInnings}.${targetBit}`,
      source: 'deterministic',
    };
  }

  // Anything else outside what our stored data clearly supports -> safe refusal
  return {
    answer: "I can't answer that from the stored match data. Try asking about the score, run rate, overs, top scorer, top wicket-taker, boundaries, extras, last ball, or a player's stats.",
    source: 'refusal',
  };
}

async function askTheMatch(question, match, rawBalls, { llmCaller = callLlm } = {}) {
  const facts = buildMatchFacts(match, rawBalls);
  const q = question.trim();

  // Compute the verified factual answer in code first.
  const computed = answerDeterministically(q, facts);

  // Never send refusals or empty-data notices to the LLM.
  if (computed.source === 'refusal' || facts.totalBallsRecorded === 0) {
    return computed;
  }

  // LLM may ONLY rephrase the code-computed answer. Reject if any name or number changes.
  if ((process.env.LLM_API_KEY || '').trim() || llmCaller !== callLlm) {
    try {
      const rephrased = await llmCaller(
        'Rephrase the FACT sentence naturally in one short sentence. You MUST keep every number, team code, and player name verbatim. Do NOT add any new facts, stats, names, or numbers.',
        `QUESTION: ${q}\nFACT: ${computed.answer}`,
        { maxTokens: 100, temperature: 0 }
      );
      if (rephrased && preservesNamesAndNumbers(computed.answer, rephrased)) {
        return { answer: rephrased.replace(/\s+/g, ' ').trim(), source: 'llm' };
      }
      if (rephrased) {
        console.warn('Ask-the-match guardrail rejected rephrasing that altered names or numbers.');
      }
    } catch (err) {
      if (!/HTTP 429/.test(err.message)) {
        console.error('LLM ask fallback:', err.message);
      }
    }
  }

  return computed;
}

// ---------------------------------------------------------------------------
// G2: AI innings summary with 3 highlights when an innings ends
// ---------------------------------------------------------------------------

function buildFallbackInningsHighlights(inningsSummary, topBatter, topBowler, bestOver) {
  const highlights = [
    `${inningsSummary.team} finished on ${inningsSummary.runs}/${inningsSummary.wickets} in ${inningsSummary.overs} overs (RR ${inningsSummary.runRate}) with ${inningsSummary.fours} four${inningsSummary.fours === 1 ? '' : 's'} and ${inningsSummary.sixes} six${inningsSummary.sixes === 1 ? '' : 'es'}.`,
  ];

  if (topBatter) {
    highlights.push(
      `Top scorer: ${topBatter.name} made ${topBatter.runs} off ${topBatter.balls} ball${topBatter.balls === 1 ? '' : 's'} (${topBatter.fours}x4, ${topBatter.sixes}x6).`
    );
  } else {
    highlights.push(`Extras contributed ${inningsSummary.extras} run${inningsSummary.extras === 1 ? '' : 's'} to the innings total.`);
  }

  if (topBowler && topBowler.wickets > 0) {
    highlights.push(
      `Best bowling: ${topBowler.name} took ${topBowler.wickets} for ${topBowler.runs} in ${topBowler.overs} overs.`
    );
  } else if (bestOver) {
    highlights.push(
      `Biggest over: over ${bestOver.over} yielded ${bestOver.runs} run${bestOver.runs === 1 ? '' : 's'} (${bestOver.wickets} wicket${bestOver.wickets === 1 ? '' : 's'}).`
    );
  } else {
    highlights.push(`Extras added ${inningsSummary.extras} run${inningsSummary.extras === 1 ? '' : 's'} to the total.`);
  }

  return highlights.slice(0, 3);
}

async function generateInningsSummary(match, inningsNum, allCycleBalls) {
  const innBalls = allCycleBalls.filter((b) => Number(b.innings) === Number(inningsNum));
  const tempMatch = { ...match, current_innings: Number(inningsNum), currentInnings: Number(inningsNum) };
  const sb = computeScoreboard(allCycleBalls, tempMatch);
  const inn = Number(inningsNum) === 1 ? sb.innings1 : sb.innings2;

  const topBatter = [...sb.batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] || null;
  const topBowler = [...sb.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] || null;

  const overMap = new Map();
  for (const b of innBalls) {
    const o = Number(b.over_num);
    if (!overMap.has(o)) overMap.set(o, { over: o, runs: 0, wickets: 0 });
    const entry = overMap.get(o);
    entry.runs += Number(b.total_runs);
    if (b.is_wicket) entry.wickets += 1;
  }
  const bestOver = Array.from(overMap.values()).sort((a, b) => b.runs - a.runs || a.over - b.over)[0] || null;

  const fallbackHighlights = buildFallbackInningsHighlights(inn, topBatter, topBowler, bestOver);
  const facts = {
    innings: Number(inningsNum),
    team: inn.team,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: inn.overs,
    runRate: inn.runRate,
    extras: inn.extras,
    fours: inn.fours,
    sixes: inn.sixes,
    topBatter,
    topBowler,
    bestOver,
  };

  let highlights = fallbackHighlights;
  let source = 'deterministic';

  if ((process.env.LLM_API_KEY || '').trim() && innBalls.length > 0) {
    try {
      const reply = await callLlm(
        'You are a concise cricket analyst. Return ONLY a JSON array of exactly 3 short highlight strings using ONLY the INNINGS_DATA JSON. Every number must come verbatim from INNINGS_DATA.',
        JSON.stringify(facts),
        { maxTokens: 180, temperature: 0.3 }
      );
      if (reply) {
        const matchArr = reply.match(/\[[\s\S]*\]/);
        if (matchArr) {
          const parsed = JSON.parse(matchArr[0]);
          if (
            Array.isArray(parsed) &&
            parsed.length === 3 &&
            parsed.every((h) => typeof h === 'string' && h.trim().length > 0 && hasOnlyGroundedNumbers(h, facts))
          ) {
            highlights = parsed.map((h) => h.trim());
            source = 'llm';
          }
        }
      }
    } catch (err) {
      console.error('LLM innings summary fallback:', err.message);
    }
  }

  const cycle = Number(match.cycle_start_seq ?? match.cycleStartSeq ?? 0);

  return {
    type: 'summary',
    matchId: match.id,
    cycle,
    innings: Number(inningsNum),
    team: inn.team,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: inn.overs,
    highlights,
    source,
  };
}

// In-memory store of innings summaries for the active cycle only.
// matchId -> { cycle: number, summaries: Array<summary> }
const cycleSummaries = new Map();

function recordInningsSummary(matchId, cycle, summary) {
  const numericCycle = Number(cycle || 0);
  const existing = cycleSummaries.get(matchId);
  if (!existing || existing.cycle < numericCycle) {
    cycleSummaries.set(matchId, { cycle: numericCycle, summaries: [summary] });
    return;
  }
  if (existing.cycle > numericCycle) {
    return; // ignore stale summary from an older cycle
  }
  const next = existing.summaries.filter((s) => Number(s.innings) !== Number(summary.innings));
  next.push(summary);
  next.sort((a, b) => Number(a.innings) - Number(b.innings));
  existing.summaries = next;
}

function getCurrentCycleSummaries(matchId, activeCycle) {
  const numericCycle = Number(activeCycle || 0);
  const existing = cycleSummaries.get(matchId);
  if (!existing || existing.cycle !== numericCycle) {
    return [];
  }
  return existing.summaries;
}

function setActiveSummaryCycle(matchId, activeCycle) {
  const numericCycle = Number(activeCycle || 0);
  const existing = cycleSummaries.get(matchId);
  if (!existing || existing.cycle < numericCycle) {
    cycleSummaries.set(matchId, { cycle: numericCycle, summaries: [] });
  }
}

function broadcastInningsSummary(match, inningsNum, allCycleBalls) {
  const targetCycle = Number(match.cycle_start_seq ?? match.cycleStartSeq ?? 0);
  setImmediate(async () => {
    try {
      const summary = await generateInningsSummary(match, inningsNum, allCycleBalls);
      const current = cycleSummaries.get(match.id);
      if (current && current.cycle > targetCycle) {
        return; // a newer loop has already started; drop the stale summary
      }
      recordInningsSummary(match.id, targetCycle, summary);
      broadcastEvent(match.id, summary);
    } catch (err) {
      console.error('Innings summary broadcast error:', err.message);
    }
  });
}

module.exports = {
  moderateMessage,
  buildFallbackCommentary,
  generateBallCommentary,
  generateAiCommentaryUpgrade,
  generateAndPersistCommentary,
  COMMENTARY_TIMEOUT_MS,
  buildMatchFacts,
  hasOnlyGroundedNumbers,
  preservesNamesAndNumbers,
  askTheMatch,
  generateInningsSummary,
  broadcastInningsSummary,
  recordInningsSummary,
  getCurrentCycleSummaries,
  setActiveSummaryCycle,
  resetLlmCooldowns,
  getModerationApiKey,
};
