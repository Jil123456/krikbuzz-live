# Krikbuzz Live

A real-time cricket match centre with a live scoreboard, ball-by-ball feed with reconnect replay, over predictions and live leaderboard, moderated fan chat, non-blocking AI commentary, and grounded **"Ask the match"** Q&A.

- **Live App (Frontend):** [https://krikbuzz-live-one.vercel.app/](https://krikbuzz-live-one.vercel.app/)
- **Live API (Backend):** [https://krikbuzz-live-2tr7.onrender.com](https://krikbuzz-live-2tr7.onrender.com) (`GET /api/health`)
- **Demo admin login:** *(set `ADMIN_EMAIL` / `ADMIN_PASSWORD` in your host env and run `npm run seed:admin`; never commit real passwords here)*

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
Ball Simulator (demo, every 2.5s) ──────────┼─► PostgreSQL (users, matches, balls, predictions, chat_messages)
                                            └─► Async AI service (commentary, moderation, grounded Q&A)
```

## Quick start

### 1. Configure backend environment
Copy `server/.env.example` to `server/.env` and fill in:
- `DATABASE_URL` — PostgreSQL connection string (e.g. Supabase, Neon, or local Postgres)
- `JWT_SECRET` — random secret used to sign Bearer JWTs
- `ADMIN_EMAIL` *(optional)* — email that receives the `admin` role on signup
- `LLM_API_KEY` *(optional)* — Gemini (`AIza...`), Groq (`gsk_...`), OpenRouter (`sk-or-...`), or OpenAI (`sk-...`). If omitted, the server uses deterministic grounded fallbacks.
- `PORT` *(optional)* — defaults to `4000`
- `SIM_INTERVAL_MS` *(optional)* — demo ball interval in ms (defaults to `2500`)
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
The client automatically switches to `wss://` when served over `https://`. *(If deploying `client/` separately on Vercel/Netlify, set `VITE_API_URL`, `VITE_WS_URL` on the client and `CORS_ORIGIN` on the server.)*

## API & WebSocket contract

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /api/health` | Public | Returns `{ "status": "ok" }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` → `201` `{ token, user }` (server assigns `fan` or `admin`; rate-limited `10/min` per IP) |
| `POST /api/auth/login` | Public | `{ email, password }` → `200` `{ token, user }` (rate-limited `15/min` per IP) |
| `GET /api/auth/me` | Bearer | Current user profile |
| `GET /api/matches` | Public | List matches with computed live scoreboards |
| `GET /api/matches/:id` | Public | Single match and full scoreboard |
| `GET /api/matches/:id/balls?since=<seq>` | Public | All deliveries with `seq > since`, ascending |
| `POST /api/matches/:id/simulate` | Admin | Records and broadcasts one delivery (`403` for `fan`) |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`). Locked once over starts (`409`); one per fan per over (`409`) |
| `GET /api/matches/:id/predictions/me` | Bearer | Caller's predictions & awarded points |
| `GET /api/matches/:id/leaderboard` | Public | Ranked fan scores (`10` exact, `3` adjacent, `0` miss) |
| `GET /api/matches/:id/chat?limit=50` | Public | Recent fan chat history |
| `POST /api/matches/:id/chat` | Bearer | Rate-limited (`5 / 10s` → `429`), AI-moderated (`422` on abuse, never stored), broadcast live |
| `POST /api/matches/:id/ask` | Public | Grounded Q&A `{ question }` → `{ answer, source }` (rate-limited `10/min` per IP) |
| `WS /ws?matchId=<id>&since=<seq>` | Public | Live `ball`, `commentary`, `chat`, `leaderboard`, `summary`, and `snapshot` messages |

## Tests & build
```powershell
# Fast offline unit tests (scoreboard math, predictions, rate limiter, moderation, AI guardrail)
cd server
npm test

# Full integration & contract test against Postgres (includes 50 concurrent WS clients + replay)
npm run test:contract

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
1. `buildMatchFacts` computes all exact stats (runs, wickets, overs, run rate, extras breakdown, batter/bowler tables, over totals, last ball) directly from stored Postgres `balls`.
2. Out-of-scope questions (weather, toss, crowd, stadium, player career/age, future predictions) are refused before any LLM call.
3. When `LLM_API_KEY` is configured, the LLM receives only the structured `MATCH_DATA` JSON with a strict grounding prompt.
4. A post-generation check (`hasOnlyGroundedNumbers`) rejects any LLM response containing a number not present in `MATCH_DATA` and falls back to the verified deterministic answer engine.

### 3. What breaks first at 100,000 fans?
- **Single-process WebSocket fan-out & memory:** One Node instance holds all TCP sockets and broadcasts sequentially. Solution: run multiple WS hub instances behind a load balancer connected via **Redis pub/sub** (G1).
- **Reconnect replay thundering herd on Postgres:** If 100,000 clients reconnect after a blip, querying Postgres per socket saturates the connection pool. Solution: serve recent balls from an in-memory / **Redis ring buffer** cache and put **PgBouncer + read replicas** in front of Postgres.
- **In-memory rate limiter:** `server/src/services/rateLimit.js` is per-process, so limits drift across instances. Solution: move sliding-window counters to Redis.
- **Static assets & commentary:** Serve the built `client/dist/` from a CDN, and keep AI commentary off the hot ball path via a background worker queue.
