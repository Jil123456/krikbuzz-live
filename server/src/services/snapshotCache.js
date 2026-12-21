// Tiny in-memory snapshot cache so GET /api/matches/:id responds instantly (<5ms)
// without hammering Postgres on every page load.
// Invalidated immediately whenever a new ball is committed or commentary updates.
const SNAPSHOT_TTL_MS = 5_000;
const snapshotCache = new Map(); // matchId -> { data, expiresAt }

function getCachedMatchSnapshot(matchId) {
  const entry = snapshotCache.get(matchId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    snapshotCache.delete(matchId);
    return null;
  }
  return entry.data;
}

function setCachedMatchSnapshot(matchId, data) {
  snapshotCache.set(matchId, { data, expiresAt: Date.now() + SNAPSHOT_TTL_MS });
}

function invalidateMatchSnapshot(matchId) {
  snapshotCache.delete(matchId);
}

module.exports = {
  getCachedMatchSnapshot,
  setCachedMatchSnapshot,
  invalidateMatchSnapshot,
};
