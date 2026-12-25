# Krikbuzz Live — Architecture

## 1. High-level overview
```text
Browser (React 19 + Vite PWA, /login & /signup auth wall)
  ├── HTTPS REST (/api/*) ────────────────────► Express 5 API (helmet + rate limits)
  └── WSS WebSocket (/ws?matchId=&since=) ────► Native ws Hub (match rooms + replay buffer)
                                                  ▲
                                                  │
Ball Simulator (demo, every 1.5s) ────────────────┼─► PostgreSQL (Supabase, rolling 5k ball retention)
                                                  └─► AI Service (Gemini / Groq / OpenRouter / OpenAI)
```

- **Backend is the source of truth:** All sequence numbers, legal-over calculations, strike rotation, prediction locking/scoring, rate limits, moderation decisions, and AI stat grounding execute on the server.
- **Persistence before broadcast:** Every delivery is committed inside a PostgreSQL transaction before being broadcast over WebSocket.

## 2. Database schema (`server/src/db/schema.sql`)
- **`users`**: `id`, case-insensitive unique `email` (`idx_users_email_lower`), `password_hash` (`bcrypt`), `name`, `role` (`'fan' | 'admin'`; signup always creates `'fan'`, admin via `seedAdmin.js` only).
- **`matches`**: `id` (`TEXT` PK, e.g. `'demo'`), `team_a`, `team_b`, `status`, `overs_limit`, `current_innings`, `batting_team`, `bowling_team`, `cycle_start_seq`.
- **`balls`**: `match_id`, `seq` (`UNIQUE (match_id, seq)`), `innings`, `over_num` (1-indexed), `ball_in_over` (strictly `1..6` legal slot), `is_legal`, `runs_off_bat`, `extras`, `extra_type`, `total_runs = runs_off_bat + extras`, `is_wicket`, `wicket_type`, `dismissed_batter`, `batter`, `bowler`, `commentary`.
- **`predictions`**: `cycle` (`matches.cycle_start_seq`), `UNIQUE (match_id, user_id, cycle, innings, over_num)`, `bucket` (`'0-5' | '6-10' | '11+'`), `points_awarded` (`NULL` until scored, then `0 | 3 | 10`).
- **`chat_messages`**: moderated messages scoped by `cycle` (`matches.cycle_start_seq`), indexed on `(match_id, cycle, created_at DESC)`.

## 3. WebSocket fan-out & race-free replay (`server/src/ws/hub.js`)
1. When `since` is omitted, the server sends `{ type: "snapshot" }` + live balls only using a **single-flight cache** (`snapshotCache.js` — 50 simultaneous connects share 1 DB load, versioned so slow loads never overwrite newer data).
2. On reconnect, the client sends `/ws?matchId=<id>&since=<lastSeq>` with exponential backoff.
3. Server subscribes the socket to the match room **before** querying PostgreSQL for `seq > since`.
4. Any live ball broadcast during the replay query is pushed into `ws._buffer` instead of being sent out of order.
5. Once Postgres returns, missed balls are sent in strict ascending `seq` order, then `ws._buffer` is drained and deduplicated by `seq`.
6. Each live ball is JSON-serialized **once** per room and sent to every open socket.
7. The `demo` match loops innings via `cycle_start_seq` while keeping `seq` strictly increasing forever. On cycle rollover, `pruneOldBalls()` removes archived balls older than `cycle_start_seq - 5000` (keeping `seq`, `predictions`, and `chat_messages` intact) so Supabase stays well under the 500 MB free tier.

## 4. Cricket engine (`ballSimulator.js` & `scoreboard.js`)
- Per-match async mutex (`withMatchLock`) + Postgres `FOR UPDATE` row lock prevent duplicate `seq` values under concurrent simulator ticks and admin `/simulate` calls.
- Drift-compensated sequential `setTimeout` (`1500ms`) never overlaps and never skips a tick on slow DB writes.
- Legal deliveries only (`is_legal = true`) advance `overs`, `ball_in_over` (`1..6`), and `runRate = (runs * 6) / legalBalls`.
- Strike rotation replays odd batter/bye/legbye runs, wicket replacements, and end-of-over swaps.

## 5. Predictions & per-cycle isolation (`predictions.js`)
- Next-over-only window verified atomically inside a `SELECT * FROM matches WHERE id = $1 FOR UPDATE` transaction (`HTTP 409` for locked or past/future overs).
- Duplicate predictions blocked by unique index `idx_predictions_unique_cycle` (`HTTP 409`).
- Scored once inside the ball-insert transaction when the over finishes (6th legal ball or innings ended early): `10` exact, `3` adjacent bucket, `0` opposite.
- Leaderboard, chat, predictions, and innings summaries are scoped per cycle; `?cycle=previous` keeps the last match's final standings.

## 6. AI grounding & resilience (`server/src/services/ai.js`)
- **Instant non-blocking commentary:** A template line built strictly from the ball's data (handling wides, no-balls, byes, leg-byes, run-outs) is saved and broadcast **with** the ball. Background LLM upgrade runs once per ball with a **2s timeout**, skips busy/stale balls so no queue builds up, and unwraps JSON responses (`sanitizeCommentaryLine`).
- **Grounded "Ask the match" & G2 summary:** `buildMatchFacts` calculates all stats from stored DB rows; player aliases resolve via `lineups.js`. Out-of-scope questions are refused immediately. The LLM may only rephrase the code-computed answer, and `preservesNamesAndNumbers` rejects any rephrasing that changes a name or number.
- **Moderation:** Rate limit (`5 msgs / 10s` → `HTTP 429`) runs *before* moderation. Local abuse regex runs first, followed by an optional LLM pass with an isolated cooldown and optional `MODERATION_LLM_API_KEY`. Flagged messages return `HTTP 422` and are never stored or broadcast.

## 7. Security & key trade-offs
- `bcrypt` password hashing (min 8 chars) + JWT Bearer auth with server-enforced roles (`fan` | `admin`), `helmet`, Vercel CSP headers, and per-IP rate limiters on auth/ask.
- **JWT in `localStorage` vs `httpOnly` cookie:** simpler cross-origin Vercel↔Render auth; XSS trade-off mitigated by React escaping and CSP.
- **Stateless JWT role:** fast (no DB hit per request), trade-off is DB role updates take effect on next login.
- **In-memory cache/rate limiter/WS rooms:** simple and fast on 1 instance; must move to Redis for multi-instance scaling.
- **Secrets:** strictly in `server/.env` (gitignored); `LLM_API_KEY` is never exposed to React.

## 8. Scaling to 100,000 fans
1. **Multiple WebSocket nodes + Redis Pub/Sub (G1 design-only):** Replace in-process `rooms` fan-out with Redis pub/sub so every node receives committed balls and pushes to its own sockets.
2. **Replay cache:** Serve recent `seq > since` bursts from a Redis stream / ring buffer to prevent reconnect storms from saturating Postgres (`max: 10`).
3. **Database scaling:** Add PgBouncer connection pooling and read replicas for `/matches`, `/leaderboard`, and `/ask`.
4. **Distributed rate limiting:** Move `rateLimit.js` sliding-window counters, `snapshotCache.js`, and cycle summaries to Redis.
5. **Edge delivery:** Serve `client/dist/` behind a CDN; queue AI commentary onto a background worker.
