/**
 * Simple in-memory sliding-window rate limiter.
 * Default: 5 requests per 10 seconds per key.
 */
function createRateLimiter({ maxRequests = 5, windowMs = 10_000 } = {}) {
  const hits = new Map(); // key -> number[] (timestamps in ms)

  function check(key, now = Date.now()) {
    const cutoff = now - windowMs;
    const prev = hits.get(key) || [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      hits.set(key, recent);
      const oldest = recent[0];
      const retryAfterMs = Math.max(0, oldest + windowMs - now);
      return { allowed: false, remaining: 0, retryAfterMs };
    }

    recent.push(now);
    hits.set(key, recent);
    return { allowed: true, remaining: maxRequests - recent.length, retryAfterMs: 0 };
  }

  function reset(key) {
    if (key !== undefined) {
      hits.delete(key);
    } else {
      hits.clear();
    }
  }

  return { check, reset };
}

module.exports = { createRateLimiter };
