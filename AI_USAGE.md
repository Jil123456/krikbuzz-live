# AI Usage Log
Tool: Google Antigravity (coding agent), Claude chat (design/review help)

## Entries

## 21 Dec: project skeleton
- Antigravity agent created the Express server (`server/`) and the Vite React client (`client/`), and installed dependencies.
- I verified `/api/health` returns `{"status":"ok"}` and the client builds.
- The agent noticed my `.gitignore` had quotes that stopped it from ignoring `node_modules` and `.env`; I fixed it before committing.

## 21 Dec: full stack implementation (M1–M7) & tests
- Configured PostgreSQL schema (`server/src/db/schema.sql`, `init.js`) against Supabase with `users`, `matches` (with `cycle_start_seq`), `balls`, `predictions`, and `chat_messages`.
- Implemented M1 auth (`signup`, `login`, `me`, `bcrypt`, Bearer JWT, server-enforced `fan`/`admin` roles) and `seedAdmin.js`.
- Implemented M2/M3 live scoreboard math (legal balls only, strike rate, economy, RRR, strike rotation), transactional ball simulator (`demo` looping forever with monotonic `seq`), admin `/simulate`, and race-free WebSocket `/ws?matchId=<id>&since=<seq>` replay hub (tested with 50 concurrent clients).
- Implemented M4 over predictions (`0-5`/`6-10`/`11+`), locking on over start, uniqueness, automatic 10/3/0 scoring, and live leaderboard broadcast.
- Implemented M5 fan chat (5 msgs/10s sliding-window rate limit returning HTTP 429, abuse moderation returning HTTP 422) and M6 non-blocking AI commentary + grounded "Ask the match" with numeric guardrail and deterministic fallback.
- Built M7 mobile-first React + Vite UI (`client/src/`) with live scoreboard, feed, over-by-over bar chart, predictions, leaderboard, chat, grounded Ask AI, auth modal (confirm password, show/hide), ARIA tabs, wicket alerts, and reconnect replay.
- Added automated unit (`npm test`) and contract (`npm run test:contract`) suites plus `README.md` and `ARCHITECTURE.md`.

## 21 Dec: G2, bonus features, and live LLM integration
- Added **G2** async AI innings summary (3 grounded highlights broadcast at innings end).
- Added **PWA offline scorecard** (`manifest.webmanifest`, `sw.js`, `localStorage` snapshot cache) and **Voice Ask the Match** (Web Speech API).
- Wired up Gemini API key (`LLM_API_KEY`) and tested live commentary, moderation, grounded Q&A, and innings summaries.
- Added LLM commentary throttling (4s key balls / 10s routine balls) and a 60s cooldown on HTTP 429 so free-tier quotas stay available for Ask, moderation, and summaries.

## 21 Dec: pre-submission review fixes & hardening
- Added `helmet` security headers, `trust proxy`, `pg.Pool` limits (`max`, `idleTimeoutMillis`, `connectionTimeoutMillis`), and per-IP rate limiters on `/api/matches/:id/ask` (10/min), `/api/auth/login` (15/min), and `/api/auth/signup` (10/min).
- Updated Express (`server/src/index.js`) to serve `client/dist` directly for single-URL production deployment (zero CORS, automatic `wss://`).
- Updated service worker (`krikbuzz-live-v2`) to use network-first for HTML navigation and skip caching hashed `/assets/*` bundles so redeploys never serve stale JS/CSS.
- Expanded `contract.test.js` with explicit assertions for `helmet` headers, prediction after over start (`409`), abusive chat not stored in DB (`422`), and rate limits on `/ask` and `/auth/login`.
- Verified graceful fallback across all AI functions when given an invalid LLM API key.

## What the AI got wrong & what I caught/verified myself
- **Initial `.gitignore` quotes:** `node_modules/` and `.env` were quoted, so Git tried to track `server/.env` and `server/node_modules`; caught and fixed before committing.
- **Invalid `.7` ball numbers in live feed:** The agent's first `ballSimulator.js` incremented `ball_in_over` on wides/no-balls, displaying `1.7`, `5.7`, `15.7`. I spotted it in the live UI; we fixed it to count legal balls only (`1..6`) and backfilled 12 rows in Supabase.
- **Gemini key prefix & retired model:** `detectProvider()` originally routed new `AQ.` Google AI Studio keys to OpenAI (HTTP 401), and `gemini-2.0-flash` / `gemini-2.5-flash-lite` returned HTTP 404. Live testing identified `gemini-flash-lite-latest` as the working model.
- **HTTP 429 commentary spam:** Calling Gemini on every 2.5s delivery (~24 RPM) triggered HTTP 429 on free tier. Added throttling + 60s cooldown.
- **Ask the Match `"who win the match"`:** The refusal regex only matched `"who will win"`, so the LLM dodged `"who win the match"` while the match was live. I caught it in the UI screenshot; fixed winner/chase handling and added unit tests for live & completed matches.
- **Oversized JSON body (`SEC09`):** Global error handler returned `500` instead of `413` for `entity.too.large`. Caught by our audit script and fixed.
- **Stale service worker cache (`krikbuzz-live-v1`):** Flagged during code review because hashed Vite assets were cached cache-first. Switched to network-first HTML and bypassed `/assets/*`.
- **Manual verification:** Ran `/api/health`, checked live `demo` match updates in Chrome, tested `Ask AI` and `Fan Chat`, and reviewed `git check-ignore` / `client/dist` secret scans.

## 22 Dec: reliability, per-cycle isolation, instant commentary, and live Round 2 verification
- **Per-cycle isolation:** Scoped predictions (`predictions.cycle`), leaderboard (`?cycle=previous` keeps last match standings), chat (`chat_messages.cycle`), and innings summaries to `matches.cycle_start_seq`; client clears and reloads state automatically when a new loop starts.
- **Predictions & auth hardening:** Restricted predictions to the next open over inside a `SELECT ... FOR UPDATE` transaction; forced signup to always assign role `fan` (admin via `seedAdmin.js` only); isolated moderation cooldown and optional `MODERATION_LLM_API_KEY`.
- **Realtime & scale:** Single-flight `snapshotCache.js` ensures 50 simultaneous WS connects trigger 1 DB load; omitted `since` sends snapshot + live only while explicit `since` replays missed balls; fixed `loadTestWs.js` to measure after all 50 initial snapshots.
- **Instant commentary & UI polish:** Saved/broadcast template commentary immediately (fixing run-out and bye/leg-bye wording), added 2s LLM timeout with stale-ball skipping and JSON unwrapping (`{"text": "..."}`), sped demo simulator to 1.5s with drift-compensated `setTimeout`, added 6-ball `Over N (x/6)` strip, `Match ball N` display, and full-page `/login` + `/signup` auth wall (`vercel.json` rewrite, `sw.js` v3).
- **Live verification:** Passed M1–M6 live in Postman and `loadTestWs.js` (11,499 stored balls with 0 gaps/dupes; 50/50 WS clients with 0 missed, 0 dupes, 0 order errors, avg 20ms / max 30ms spread; reconnect replay consecutive with 0 dupes).
- **Caught during live testing:** Fixed `loadTestWs.js` false-positive boundary count (`39`), fixed LLM returning JSON-wrapped commentary (`seq 6790`), fixed stale `localStorage` cursor skipping live balls, fixed old fan JWT returning `403` after DB role promotion (log out/in), and updated `README.md` to match current `1.5s` / per-cycle behavior.
