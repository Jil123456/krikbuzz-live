# Krikbuzz Live — Architecture

## 1. High-level overview
```text
Browser (React 19 + Vite PWA)
  ├── HTTPS REST (/api/*) ────────────────────► Express 5 API
  └── WSS WebSocket (/ws?matchId=&since=) ────► Native ws Hub (match rooms + replay buffer)
                                                  ▲
                                                  │
Ball Simulator (demo, every 2.5s) ────────────────┼─► PostgreSQL (Supabase / Neon)
                                                  └─► AI Service (Gemini / Groq / OpenRouter / OpenAI)
```

- **Backend is the source of truth:** All sequence numbers, legal-over calculations, strike rotation, prediction locking/scoring, rate limits, moderation decisions, and AI stat grounding execute on the server.
- **Persistence before broadcast:** Every delivery is committed inside a PostgreSQL transaction before being broadcast over WebSocket.

## 2. Database schema (`server/src/db/schema.sql`)
- **`users`**: `id`, case-insensitive unique `email`, `password_hash` (`bcrypt`), `name`, `role` (`'fan' | 'admin'`).
- **`matches`**: `id` (`TEXT` PK, e.g. `'demo'`), `team_a`, `team_b`, `status`, `overs_limit`, `current_innings`, `batting_team`, `bowling_team`, `cycle_start_seq`.
- **`balls`**: `match_id`, `seq` (`UNIQUE (match_id, seq)`), `innings`, `over_num` (1-indexed), `ball_in_over` (strictly `1..6` legal slot), `is_legal`, `runs_off_bat`, `extras`, `extra_type`, `total_runs = runs_off_bat + extras`, `is_wicket`, `wicket_type`, `dismissed_batter`, `batter`, `bowler`, `commentary`.
- **`predictions`**: `UNIQUE (match_id, user_id, innings, over_num)`, `bucket` (`'0-5' | '6-10' | '11+'`), `points_awarded` (`NULL` until scored, then `0 | 3 | 10`).
- **`chat_messages`**: moderated messages per match, indexed on `(match_id, created_at DESC)`.

## 3. WebSocket fan-out & race-free replay (`server/src/ws/hub.js`)
1. Client tracks highest received `seq` in memory and `localStorage` (`krikbuzz_seq_<matchId>`) and reconnects with exponential backoff to `/ws?matchId=<id>&since=<lastSeq>`.
2. Server subscribes the socket to the match room **before** querying PostgreSQL for `seq > since`.
3. Any live ball broadcast during the replay query is pushed into `ws._buffer` instead of being sent out of order.
4. Once Postgres returns, missed balls are sent in strict ascending `seq` order, then `ws._buffer` is drained and deduplicated by `seq`.
5. Each live ball is JSON-serialized **once** per room and sent to every open socket.
6. The `demo` match loops innings via `cycle_start_seq` while keeping `seq` strictly increasing forever so reconnect cursors never break.

## 4. Cricket engine (`ballSimulator.js` & `scoreboard.js`)
- Per-match async mutex (`withMatchLock`) + Postgres `FOR UPDATE` row lock prevent duplicate `seq` values under concurrent simulator ticks and admin `/simulate` calls.
- Legal deliveries only (`is_legal = true`) advance `overs`, `ball_in_over` (`1..6`), and `runRate = (runs * 6) / legalBalls`.
- Strike rotation replays odd batter/bye/legbye runs, wicket replacements, and end-of-over swaps.
- Scoreboard computes `strikeRate`, `economy`, `target`, `runsNeeded`, `ballsRemaining`, `requiredRunRate`, `striker`, `nonStriker`, `currentBowler`, `lastWicket`, and `overBreakdown`.

## 5. Predictions & scoring (`predictions.js`)
- Locked server-side as soon as **any** delivery of `(matchId, innings, over)` exists in the current cycle (`HTTP 409`).
- Duplicate predictions blocked by both API check and `UNIQUE (match_id, user_id, innings, over_num)` (`HTTP 409`).
- Scored once inside the ball-insert transaction when the over finishes (6th legal ball or innings ended early): `10` exact, `3` adjacent bucket, `0` opposite.
- Updated leaderboard broadcasts live via `{ type: "leaderboard", ... }`.

## 6. AI grounding & resilience (`server/src/services/ai.js`)
- **Non-blocking commentary:** Dispatched via `setImmediate` after `broadcastBall`. Throttled (`4s` key balls / `10s` routine balls) with a `60s` cooldown on `HTTP 429` so free-tier quotas stay available for high-value requests.
- **Grounded "Ask the match" & G2 summary:** `buildMatchFacts` calculates all stats from stored DB rows. Out-of-scope questions are refused immediately. Any LLM reply passes `hasOnlyGroundedNumbers` before reaching the user — hallucinated numbers fall back to the deterministic answer engine.
- **Moderation:** Rate limit (`5 msgs / 10s` → `HTTP 429`) runs *before* moderation. Local abuse regex runs first, followed by an optional LLM pass when configured. Flagged messages return `HTTP 422` and are never stored or broadcast.

## 7. Security decisions
- `bcrypt` password hashing (min 8 chars on signup) + JWT Bearer auth with server-enforced roles (`fan` | `admin`).
- Parameterized SQL queries everywhere; `express.json({ limit: '100kb' })`; configurable `CORS_ORIGIN`.
- Secrets live strictly in `server/.env` (gitignored); `LLM_API_KEY` is never exposed to React.

## 8. Scaling to 100,000 fans
1. **Multiple WebSocket nodes + Redis Pub/Sub:** Replace in-process `rooms` fan-out with Redis pub/sub so every node receives committed balls and pushes to its own sockets.
2. **Replay cache:** Serve recent `seq > since` bursts from a Redis stream / ring buffer to prevent reconnect storms from saturating Postgres.
3. **Database scaling:** Add PgBouncer connection pooling and read replicas for `/matches`, `/leaderboard`, and `/ask`.
4. **Distributed rate limiting:** Move `rateLimit.js` sliding-window counters to Redis.
5. **Edge delivery:** Serve `client/dist/` behind a CDN; queue AI commentary onto a background worker.
