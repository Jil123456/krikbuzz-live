// In-memory snapshot cache with single-flight loading and version checks so:
// 1. Concurrent callers on a cache miss share one DB load.
// 2. A slow load never overwrites newer cached data or re-populates an invalidated entry.
// 3. Authoritative writes (new ball commits) immediately warm the cache and bump version.
const SNAPSHOT_TTL_MS = 5_000;
const snapshotCache = new Map(); // matchId -> { data, expiresAt }
const cacheVersions = new Map(); // matchId -> number
const inFlightLoads = new Map(); // matchId -> Promise<data | null>

function getCacheVersion(matchId) {
  return cacheVersions.get(matchId) || 0;
}

function bumpCacheVersion(matchId) {
  const next = getCacheVersion(matchId) + 1;
  cacheVersions.set(matchId, next);
  return next;
}

function getSnapshotLastSeq(data) {
  const seq = Number(data?.scoreboard?.lastSeq);
  return Number.isFinite(seq) ? seq : -1;
}

function getCachedMatchSnapshot(matchId) {
  const entry = snapshotCache.get(matchId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    snapshotCache.delete(matchId);
    return null;
  }
  return entry.data;
}

function setCachedMatchSnapshot(matchId, data, { expectedVersion } = {}) {
  const currentVersion = getCacheVersion(matchId);
  if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
    return false;
  }

  const existing = getCachedMatchSnapshot(matchId);
  const incomingSeq = getSnapshotLastSeq(data);
  const existingSeq = existing ? getSnapshotLastSeq(existing) : -1;
  if (existing && incomingSeq >= 0 && existingSeq > incomingSeq) {
    return false;
  }

  snapshotCache.set(matchId, { data, expiresAt: Date.now() + SNAPSHOT_TTL_MS });
  bumpCacheVersion(matchId);
  return true;
}

function invalidateMatchSnapshot(matchId) {
  snapshotCache.delete(matchId);
  inFlightLoads.delete(matchId);
  bumpCacheVersion(matchId);
}

/**
 * Loads a match snapshot using cache + single-flight deduplication.
 * Concurrent callers on a cache miss share the same in-flight Promise.
 * The in-flight entry is always cleared on success or failure.
 */
function loadMatchSnapshotSingleFlight(matchId, loader) {
  const cached = getCachedMatchSnapshot(matchId);
  if (cached) {
    return Promise.resolve(cached);
  }

  const existingPromise = inFlightLoads.get(matchId);
  if (existingPromise) {
    return existingPromise;
  }

  const startVersion = getCacheVersion(matchId);
  const loadPromise = Promise.resolve()
    .then(() => loader())
    .then((data) => {
      if (data) {
        setCachedMatchSnapshot(matchId, data, { expectedVersion: startVersion });
      }
      return data;
    })
    .finally(() => {
      if (inFlightLoads.get(matchId) === loadPromise) {
        inFlightLoads.delete(matchId);
      }
    });

  inFlightLoads.set(matchId, loadPromise);
  return loadPromise;
}

module.exports = {
  getCachedMatchSnapshot,
  setCachedMatchSnapshot,
  invalidateMatchSnapshot,
  loadMatchSnapshotSingleFlight,
};
