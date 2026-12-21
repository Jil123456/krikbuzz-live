-- Krikbuzz Live database schema (PostgreSQL)
-- Safe to run multiple times (idempotent).

-- M1: Users and server-enforced roles ('fan' | 'admin')
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Case-insensitive unique email index
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (lower(email));

-- Matches (includes the always-live match with id = 'demo')
CREATE TABLE IF NOT EXISTS matches (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  team_a          TEXT NOT NULL,
  team_b          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'upcoming'
                  CHECK (status IN ('upcoming', 'live', 'innings_break', 'completed')),
  overs_limit     INT NOT NULL DEFAULT 20 CHECK (overs_limit > 0),
  current_innings INT NOT NULL DEFAULT 1 CHECK (current_innings IN (1, 2)),
  batting_team    TEXT NOT NULL,
  bowling_team    TEXT NOT NULL,
  cycle_start_seq INT NOT NULL DEFAULT 0 CHECK (cycle_start_seq >= 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent migration for existing databases created before cycle_start_seq
ALTER TABLE matches
  ADD COLUMN IF NOT EXISTS cycle_start_seq INT NOT NULL DEFAULT 0;

-- M2 & M3: Sequenced ball-by-ball deliveries for live feed, scoreboard & replay
-- over_num is 1-indexed (1..overs_limit) to align with the predictions API.
-- is_legal is FALSE for wides and no-balls so overs and run rate count legal balls only.
CREATE TABLE IF NOT EXISTS balls (
  id               BIGSERIAL PRIMARY KEY,
  match_id         TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq              INT NOT NULL CHECK (seq > 0),
  innings          INT NOT NULL CHECK (innings IN (1, 2)),
  over_num         INT NOT NULL CHECK (over_num >= 1),
  ball_in_over     INT NOT NULL CHECK (ball_in_over >= 1),
  is_legal         BOOLEAN NOT NULL DEFAULT TRUE,
  runs_off_bat     INT NOT NULL DEFAULT 0 CHECK (runs_off_bat >= 0),
  extras           INT NOT NULL DEFAULT 0 CHECK (extras >= 0),
  extra_type       TEXT NULL CHECK (extra_type IN ('wide', 'noball', 'bye', 'legbye')),
  total_runs       INT NOT NULL CHECK (total_runs = runs_off_bat + extras),
  is_wicket        BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_type      TEXT NULL,
  dismissed_batter TEXT NULL,
  batter           TEXT NOT NULL,
  bowler           TEXT NOT NULL,
  commentary       TEXT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq)
);

-- Speeds up over aggregation (predictions scoring) and Ask-the-match queries
CREATE INDEX IF NOT EXISTS idx_balls_match_innings_over
  ON balls (match_id, innings, over_num, seq);

-- M4: Over run-bucket predictions & leaderboard scoring
-- One prediction per fan per over per innings; points_awarded is NULL until scored.
CREATE TABLE IF NOT EXISTS predictions (
  id             BIGSERIAL PRIMARY KEY,
  match_id       TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id        INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  innings        INT NOT NULL CHECK (innings IN (1, 2)),
  over_num       INT NOT NULL CHECK (over_num >= 1),
  bucket         TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points_awarded INT NULL CHECK (points_awarded IN (0, 3, 10)),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, user_id, innings, over_num)
);

CREATE INDEX IF NOT EXISTS idx_predictions_match_over
  ON predictions (match_id, innings, over_num);

CREATE INDEX IF NOT EXISTS idx_predictions_match_user
  ON predictions (match_id, user_id);

-- M5: Moderated realtime fan chat per match
CREATE TABLE IF NOT EXISTS chat_messages (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name  TEXT NOT NULL,
  text       TEXT NOT NULL CHECK (char_length(text) > 0 AND char_length(text) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_match_created
  ON chat_messages (match_id, created_at DESC);
