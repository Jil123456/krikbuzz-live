# AI Usage Log
Tool: Google Antigravity (coding agent), Claude chat (design help)

## Entries

## 21 Dec: project skeleton
- Antigravity agent created the Express server (server/) and the Vite React client (client/), and installed dependencies.
- I verified /api/health returns {"status":"ok"} and the client builds.
- The agent noticed my .gitignore had quotes that stopped it from ignoring node_modules and .env; I fixed it by hand before committing.

## 21 Dec: full stack implementation (M1–M7) & tests
- Configured PostgreSQL schema (`server/src/db/schema.sql`, `init.js`) against Supabase with `users`, `matches` (with `cycle_start_seq`), `balls`, `predictions`, and `chat_messages`.
- Implemented M1 auth (`signup`, `login`, `me`, `bcrypt`, Bearer JWT, server-enforced `fan`/`admin` roles).
- Implemented M2/M3 live scoreboard math (legal balls only), transactional ball simulator (`demo` looping forever with monotonic `seq`), admin `/simulate`, and race-free WebSocket `/ws?matchId=<id>&since=<seq>` replay hub (tested with 50 concurrent clients).
- Implemented M4 over predictions (`0-5`/`6-10`/`11+`), locking on over start, uniqueness, automatic 10/3/0 scoring, and live leaderboard broadcast.
- Implemented M5 fan chat (5 msgs/10s sliding-window rate limit returning HTTP 429, abuse moderation returning HTTP 422) and M6 non-blocking AI commentary + grounded "Ask the match" with numeric guardrail and deterministic fallback.
- Built M7 mobile-first React + Vite UI (`client/src/`) with live scoreboard, feed, predictions, leaderboard, chat, grounded Ask AI, auth modal, ARIA tabs, and reconnect replay.
- Added automated unit (`npm test`) and contract (`npm run test:contract`) suites plus walkthrough notes in `README.md`.