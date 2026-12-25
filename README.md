# Krikbuzz Live

A real-time cricket match centre with a live scoreboard, ball-by-ball feed with reconnect replay, over predictions and live leaderboard, moderated fan chat, non-blocking AI commentary, and grounded **"Ask the match"** Q&A.

- **Live App (Frontend):** [https://krikbuzz-live-one.vercel.app/](https://krikbuzz-live-one.vercel.app/)
- **Live API (Backend):** [https://krikbuzz-live-2tr7.onrender.com](https://krikbuzz-live-2tr7.onrender.com) (`GET /api/health`)
- **Demo admin login:** *(set `ADMIN_EMAIL` / `ADMIN_PASSWORD` in your host env and run `npm run seed:admin`; never commit real passwords here)*
- **Test fan login:** Public signup is open at `/signup` — create any fan account in seconds to explore the dashboard, predictions, chat, and Ask AI.
- **Docs:** [ARCHITECTURE.md](ARCHITECTURE.md) · [AI_USAGE.md](AI_USAGE.md) · [server/.env.example](server/.env.example)

## Stack
- **Backend (`server/`):** Node.js, Express 5, `helmet`, `ws` (native WebSockets), PostgreSQL (`pg` Pool with `max: 10`), `bcrypt`, `jsonwebtoken`
- **Frontend (`client/`):** React 19, Vite 8, mobile-first dark stadium UI, PWA manifest & service worker, Web Speech API voice input
- **Scaling status (G1 — Redis Pub/Sub):** **Design-only** in this submission (single-instance in-memory room hub). See `ARCHITECTURE.md` for the multi-instance Redis Pub/Sub scaling plan.

## Architecture
```text
React + Vite client (mobile-first)
  ├── REST (/api/*) ───────────────────► Express API (auth, matches, predictions, chat, ask)
  └── WebSocket (/ws?matchId=&since=) ─► WS Hub (room fan-out + race-free replay buffer)
                                            ▲
                                            │
Ball Simulator (demo, every 1.5s) ──────────┼─► PostgreSQL (users, matches, balls, predictions, chat_messages)
                                            └─► Async AI service (commentary, moderation, grounded Q&A)
```

## Quick start

### 1. Configure backend environment
Copy `server/.env.example` to `server/.env` and fill in:
- `DATABASE_URL` — PostgreSQL connection string (e.g. Supabase, Neon, or local Postgres)
- `JWT_SECRET` — random secret used to sign Bearer JWTs
- `ADMIN_EMAIL` / `ADMIN_PASSWORD` *(optional)* — used **only** by `npm run seed:admin` to create the admin account (`POST /api/auth/signup` always creates role `fan`)
- `LLM_API_KEY` *(optional)* — Gemini (`AIza...`), Groq (`gsk_...`), OpenRouter (`sk-or-...`), or OpenAI (`sk-...`). If omitted, the server uses deterministic grounded fallbacks.
- `MODERATION_LLM_API_KEY` *(optional)* — dedicated LLM key for chat moderation with its own rate-limit cooldown (falls back to `LLM_API_KEY`). Optional overrides: `MODERATION_LLM_PROVIDER`, `MODERATION_LLM_MODEL`, `MODERATION_LLM_BASE_URL`.
- `PORT` *(optional)* — defaults to `4000`
- `SIM_INTERVAL_MS` *(optional)* — demo ball interval in ms (defaults to `1500`)
- `DISABLE_SIMULATOR` *(optional)* — set to `true` to disable the background demo loop

### 2. Initialize the database
```powershell
cd server
npm install
npm run db:init
```
This applies `server/src/db/schema.sql` idempotently and seeds the always-live `demo` match (`IND vs AUS · Demo T20`).

### 3. Run backend & frontend (development)
Terminal 1:
```powershell
cd server
npm run dev
```
Terminal 2:
```powershell
cd client
npm install
npm run dev
```
Open `http://localhost:5173`. Vite proxies `/api` and `/ws` directly to `http://localhost:4000`.

### 4. Production deployment (single URL, no CORS needed)
`server/src/index.js` automatically serves `client/dist/` and falls back to `index.html` for non-`/api` and non-`/ws` routes when built:
```powershell
npm --prefix client install
npm --prefix client run build
npm --prefix server install
npm --prefix server run db:init
npm --prefix server start
```
The client automatically switches to `wss://` when served over `https://` and includes a full-page `/login` and `/signup` auth wall (the dashboard and WebSocket only open after login; `client/vercel.json` rewrites SPA routes to `index.html`). *(If deploying `client/` separately on Vercel/Netlify, set `VITE_API_URL`, `VITE_WS_URL` on the client and `CORS_ORIGIN` on the server.)*

## API & WebSocket contract

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /api/health` | Public | Returns `{ "status": "ok" }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` → `201` `{ token, user }` (always assigns role `fan`; rate-limited `10/min` per IP) |
| `POST /api/auth/login` | Public | `{ email, password }` → `200` `{ token, user }` (rate-limited `15/min` per IP) |
| `GET /api/auth/me` | Bearer | Current user profile |
| `GET /api/matches` | Public | List matches with computed live scoreboards |
| `GET /api/matches/:id` | Public | Single match and full scoreboard |
| `GET /api/matches/:id/balls?since=<seq>` | Public | All deliveries with `seq > since`, ascending |
| `POST /api/matches/:id/simulate` | Admin | Records and broadcasts one delivery (`403` for `fan`) |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`). Accepts **only the next over** (final over of innings 1 → innings 2 over 1; completed match → next loop innings 1 over 1), checked atomically with `FOR UPDATE`; scoped by match `cycle` (`cycle_start_seq`); one per fan per cycle/innings/over (`409`) |
| `GET /api/matches/:id/predictions/me` | Bearer | Caller's predictions & awarded points for the active cycle (or upcoming loop cycle when `completed`) |
| `GET /api/matches/:id/leaderboard` | Public | Ranked fan scores for the **current match cycle** (`10` exact, `3` adjacent, `0` miss). Pass `?cycle=previous` for the previous match cycle's final leaderboard. |
| `GET /api/matches/:id/chat?limit=50` | Public | Recent fan chat history for the **current match cycle** (`chat_messages.cycle`) |
| `POST /api/matches/:id/chat` | Bearer | Rate-limited (`5 / 10s` → `429`), AI-moderated with an isolated cooldown & optional `MODERATION_LLM_API_KEY` (`422` on abuse, never stored), broadcast live |
| `POST /api/matches/:id/ask` | Public | Grounded Q&A `{ question }` → `{ answer, source }` (resolves player aliases/surnames & team lineups, computes answer in code first, only keeps LLM rephrasing if all names/numbers match; rate-limited `10/min` per IP) |
| `WS /ws?matchId=<id>&since=<seq>` | Public | Live `ball`, `commentary`, `chat`, `leaderboard`, `summary`, and `snapshot` messages. Omitting `since` sends snapshot + live balls only; passing `since` (including `0`) replays every ball with `seq > since` in order with no duplicates. |

## Tests & build
```powershell
# Fast offline unit tests (scoreboard math, predictions, rate limiter, moderation, AI guardrail)
cd server
npm test

# Full integration & contract test against a LOCAL/TEST Postgres DB (guarded against prod Supabase)
# Set TEST_DATABASE_URL first, e.g.: $env:TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/krikbuzz_test"
npm run test:contract

# 50-client WebSocket load, ordering & latency test
node scripts/loadTestWs.js --url=ws://localhost:4000/ws --matchId=demo --clients=50 --balls=5

# Frontend lint & production build
cd ../client
npm run lint
npm run build
```

## Architecture & walkthrough notes

### 1. How does a reconnecting fan get every missed ball?
1. The client tracks the highest `seq` it has processed (`lastSeqRef`) and reconnects with exponential backoff to `/ws?matchId=<id>&since=<lastSeq>`.
2. On the server (`server/src/ws/hub.js`), the socket is **subscribed to the match room before querying Postgres** for `seq > since`.
3. Any live ball broadcast while the DB query is in flight is buffered in `ws._buffer` instead of sent out of order.
4. Once the replay query returns, missed balls are sent in strict ascending `seq` order, then buffered live balls are drained and deduplicated by `seq`.
5. The `demo` match uses `cycle_start_seq` to loop innings forever **without ever resetting `seq`**, so old cursors always stay valid.

### 2. How do you stop the AI from inventing stats?
1. `buildMatchFacts` computes all exact stats (runs, wickets, overs, run rate, extras breakdown, batter/bowler tables across the cycle, team lineups, over totals, last ball) directly from stored Postgres `balls`.
2. Out-of-scope questions (weather, toss, crowd, stadium, player career/age, future predictions) are refused before any LLM call.
3. Player full names, first names, and surnames (e.g. "Virat", "Virat Kohli", "Kohli") resolve to stored names (`V. Kohli`), and "Is X playing?" checks the full team lineup even if the player has not batted or bowled yet.
4. `askTheMatch` computes the factual answer in code first. When `LLM_API_KEY` is configured, the LLM is only allowed to rephrase that computed answer, and `preservesNamesAndNumbers` rejects any rephrasing that changes a name or number (falling back to the code answer).

### 3. What breaks first at 100,000 fans?
- **Single-process WebSocket fan-out & memory:** One Node instance holds all TCP sockets and broadcasts sequentially. Solution: run multiple WS hub instances behind a load balancer connected via **Redis pub/sub** (G1).
- **Reconnect replay thundering herd on Postgres:** If 100,000 clients reconnect after a blip, querying Postgres per socket saturates the connection pool. Solution: serve recent balls from an in-memory / **Redis ring buffer** cache and put **PgBouncer + read replicas** in front of Postgres.
- **In-memory rate limiter:** `server/src/services/rateLimit.js` is per-process, so limits drift across instances. Solution: move sliding-window counters to Redis.
- **Static assets & commentary:** Serve the built `client/dist/` from a CDN, and keep AI commentary off the hot ball path via a background worker queue.
