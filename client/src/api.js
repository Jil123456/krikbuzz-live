const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '')

export class ApiError extends Error {
  constructor(message, status, data = null, retryAfter = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.data = data
    this.retryAfter = retryAfter
  }
}

export function buildWsUrl(matchId, since = 0) {
  const configured = (import.meta.env.VITE_WS_URL || '').replace(/\/$/, '')
  let base
  if (configured) {
    base = configured
  } else if (API_BASE) {
    base = `${API_BASE.replace(/^http/, 'ws')}/ws`
  } else {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    base = `${protocol}//${window.location.host}/ws`
  }
  const params = new URLSearchParams({ matchId })
  if (since !== null && since !== undefined && since !== '') {
    params.set('since', String(Math.max(0, Number(since) || 0)))
  }
  return `${base}?${params.toString()}`
}

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`

  let res
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError('Unable to reach server. Please check your connection.', 0)
  }

  let data = null
  const contentType = res.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    try {
      data = await res.json()
    } catch {
      data = null
    }
  }

  if (!res.ok) {
    const retryAfterHeader = res.headers.get('retry-after')
    const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : null
    const message = data?.error || data?.message || `Request failed (${res.status})`
    throw new ApiError(message, res.status, data, retryAfter)
  }

  return data
}

export const api = {
  health: () => request('/api/health'),
  signup: (payload) => request('/api/auth/signup', { method: 'POST', body: payload }),
  login: (payload) => request('/api/auth/login', { method: 'POST', body: payload }),
  me: (token) => request('/api/auth/me', { token }),
  getMatches: () => request('/api/matches'),
  getMatch: (id) => request(`/api/matches/${encodeURIComponent(id)}`),
  getBalls: (id, since = 0) =>
    request(`/api/matches/${encodeURIComponent(id)}/balls?since=${encodeURIComponent(since)}`),
  simulateBall: (id, token) =>
    request(`/api/matches/${encodeURIComponent(id)}/simulate`, { method: 'POST', token }),
  submitPrediction: (id, payload, token) =>
    request(`/api/matches/${encodeURIComponent(id)}/predictions`, {
      method: 'POST',
      body: payload,
      token,
    }),
  getMyPredictions: (id, token) =>
    request(`/api/matches/${encodeURIComponent(id)}/predictions/me`, { token }),
  getLeaderboard: (id) =>
    request(`/api/matches/${encodeURIComponent(id)}/leaderboard`),
  getPreviousLeaderboard: (id) =>
    request(`/api/matches/${encodeURIComponent(id)}/leaderboard?cycle=previous`),
  getChat: (id, limit = 50) =>
    request(`/api/matches/${encodeURIComponent(id)}/chat?limit=${limit}`),
  sendChat: (id, text, token) =>
    request(`/api/matches/${encodeURIComponent(id)}/chat`, {
      method: 'POST',
      body: { text },
      token,
    }),
  askMatch: (id, question) =>
    request(`/api/matches/${encodeURIComponent(id)}/ask`, {
      method: 'POST',
      body: { question },
    }),
}
