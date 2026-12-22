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
-- One prediction per fan per over per innings per cycle; points_awarded is NULL until scored.
-- cycle matches matches.cycle_start_seq so the demo match can loop forever without collisions.
CREATE TABLE IF NOT EXISTS predictions (
  id             BIGSERIAL PRIMARY KEY,
  match_id       TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id        INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cycle          INT NOT NULL DEFAULT 0 CHECK (cycle >= 0),
  innings        INT NOT NULL CHECK (innings IN (1, 2)),
  over_num       INT NOT NULL CHECK (over_num >= 1),
  bucket         TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points_awarded INT NULL CHECK (points_awarded IN (0, 3, 10)),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent migration for existing databases created before predictions.cycle
ALTER TABLE predictions
  ADD COLUMN IF NOT EXISTS cycle INT NOT NULL DEFAULT 0;

-- Drop the old 4-column unique constraint (by real pg_constraint lookup, safe to re-run)
DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE rel.relname = 'predictions'
      AND nsp.nspname = current_schema()
      AND con.contype = 'u'
      AND (
        SELECT array_agg(att.attname::TEXT ORDER BY att.attname)
        FROM unnest(con.conkey) AS k(attnum)
        JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = k.attnum
      ) = ARRAY['innings', 'match_id', 'over_num', 'user_id']
  LOOP
    EXECUTE format('ALTER TABLE predictions DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_predictions_unique_cycle
  ON predictions (match_id, user_id, cycle, innings, over_num);

DROP INDEX IF EXISTS idx_predictions_match_over;
CREATE INDEX IF NOT EXISTS idx_predictions_match_over
  ON predictions (match_id, cycle, innings, over_num);

CREATE INDEX IF NOT EXISTS idx_predictions_match_user
  ON predictions (match_id, user_id);

-- M5: Moderated realtime fan chat per match
-- cycle matches matches.cycle_start_seq so each demo loop starts with an empty chat without deleting old messages.
CREATE TABLE IF NOT EXISTS chat_messages (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name  TEXT NOT NULL,
  cycle      INT NOT NULL DEFAULT 0 CHECK (cycle >= 0),
  text       TEXT NOT NULL CHECK (char_length(text) > 0 AND char_length(text) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent migration for existing databases created before chat_messages.cycle
ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS cycle INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_chat_messages_match_created
  ON chat_messages (match_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_messages_match_cycle_created
  ON chat_messages (match_id, cycle, created_at DESC);
