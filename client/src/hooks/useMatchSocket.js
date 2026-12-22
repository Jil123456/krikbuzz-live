import { useEffect, useRef, useState } from 'react'
import { api, buildWsUrl } from '../api'

const MAX_BALLS_KEPT = 240
const MAX_CHAT_KEPT = 100

function readCachedSnapshot(matchId) {
  try {
    const raw = window.localStorage.getItem(`krikbuzz_cache_${matchId}`)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeCachedSnapshot(matchId, payload) {
  try {
    window.localStorage.setItem(`krikbuzz_cache_${matchId}`, JSON.stringify(payload))
  } catch {
    // ignore storage quota errors
  }
}

function readLastSeq(matchId) {
  try {
    const val = Number(window.localStorage.getItem(`krikbuzz_seq_${matchId}`))
    return Number.isInteger(val) && val > 0 ? val : 0
  } catch {
    return 0
  }
}

function writeLastSeq(matchId, seq) {
  try {
    window.localStorage.setItem(`krikbuzz_seq_${matchId}`, String(seq))
  } catch {
    // ignore storage errors
  }
}

function mergeChatMessages(existing, incoming) {
  const byId = new Map()
  for (const m of existing) {
    if (m && m.id != null) byId.set(m.id, m)
  }
  for (const m of incoming) {
    if (m && m.id != null) byId.set(m.id, m)
  }
  const merged = Array.from(byId.values())
  merged.sort((a, b) => {
    const ta = a.createdAt ? Date.parse(a.createdAt) : NaN
    const tb = b.createdAt ? Date.parse(b.createdAt) : NaN
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb
    return Number(a.id) - Number(b.id)
  })
  return merged.length > MAX_CHAT_KEPT ? merged.slice(-MAX_CHAT_KEPT) : merged
}

/**
 * Manages REST hydration + WebSocket realtime stream with automatic
 * exponential-backoff reconnect, lossless `?since=<lastSeq>` replay,
 * persisted cursor, wicket notifications, and offline cached scorecard fallback.
 */
export function useMatchSocket(matchId, reloadKey = 0) {
  const [match, setMatch] = useState(null)
  const [scoreboard, setScoreboard] = useState(null)
  const [balls, setBalls] = useState([])
  const [chatMessages, setChatMessages] = useState([])
  const [leaderboard, setLeaderboard] = useState([])
  const [previousLeaderboard, setPreviousLeaderboard] = useState([])
  const [previousCycle, setPreviousCycle] = useState(null)
  const [cycleResetVersion, setCycleResetVersion] = useState(0)
  const [inningsSummary, setInningsSummary] = useState(null)
  const [wicketAlert, setWicketAlert] = useState(null)
  const [usingCache, setUsingCache] = useState(false)
  const [connectionState, setConnectionState] = useState('connecting') // 'connecting' | 'live' | 'reconnecting' | 'offline'
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const lastSeqRef = useRef(0)
  const currentCycleRef = useRef(null)
  const wsRef = useRef(null)
  const reconnectTimerRef = useRef(null)
  const retryCountRef = useRef(0)
  const cancelledRef = useRef(false)

  useEffect(() => {
    if (!matchId) return undefined

    cancelledRef.current = false
    lastSeqRef.current = readLastSeq(matchId)
    currentCycleRef.current = null
    retryCountRef.current = 0
    let hasOpenedOnce = false
    let hydrateTimer = null
    let hydrateAttempts = 0

    const syncChatAndLeaderboard = ({ replaceChat = false } = {}) => {
      Promise.allSettled([
        api.getChat(matchId, 50),
        api.getLeaderboard(matchId),
        api.getPreviousLeaderboard(matchId),
      ]).then(([chatResult, lbResult, prevLbResult]) => {
        if (cancelledRef.current) return
        if (chatResult.status === 'fulfilled' && Array.isArray(chatResult.value?.messages)) {
          setChatMessages((prev) =>
            replaceChat ? chatResult.value.messages : mergeChatMessages(prev, chatResult.value.messages)
          )
        }
        if (lbResult.status === 'fulfilled' && Array.isArray(lbResult.value?.leaderboard)) {
          setLeaderboard(lbResult.value.leaderboard)
        }
        if (prevLbResult.status === 'fulfilled' && Array.isArray(prevLbResult.value?.leaderboard)) {
          setPreviousLeaderboard(prevLbResult.value.leaderboard)
          setPreviousCycle(
            prevLbResult.value.cycle === null || prevLbResult.value.cycle === undefined
              ? null
              : Number(prevLbResult.value.cycle)
          )
        }
      })
    }

    const handleNewCycle = (newCycle, { keepBall = null, nextMatch = null, nextScoreboard = null } = {}) => {
      const numericCycle = Number(newCycle)
      if (!Number.isFinite(numericCycle)) return
      currentCycleRef.current = numericCycle
      if (nextMatch) setMatch(nextMatch)
      if (nextScoreboard) setScoreboard(nextScoreboard)
      setBalls(keepBall ? [keepBall] : [])
      setChatMessages([])
      setLeaderboard([])
      setInningsSummary(null)
      setWicketAlert(null)
      setCycleResetVersion((v) => v + 1)
      writeCachedSnapshot(matchId, {
        match: nextMatch || null,
        scoreboard: nextScoreboard || null,
        balls: keepBall ? [keepBall] : [],
        savedAt: new Date().toISOString(),
      })
      syncChatAndLeaderboard({ replaceChat: true })
    }

    const connectWs = () => {
      if (cancelledRef.current) return
      if (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) {
        return
      }
      const since = lastSeqRef.current
      const ws = new WebSocket(buildWsUrl(matchId, since))
      wsRef.current = ws

      ws.addEventListener('open', () => {
        if (cancelledRef.current) {
          ws.close()
          return
        }
        const isReconnect = hasOpenedOnce
        hasOpenedOnce = true
        retryCountRef.current = 0
        setError(null)
        setConnectionState('live')
        if (isReconnect) {
          syncChatAndLeaderboard()
        }
      })

      ws.addEventListener('message', (event) => {
        if (cancelledRef.current) return
        let msg
        try {
          msg = JSON.parse(event.data)
        } catch {
          return
        }

        if (msg.type === 'cycle' && msg.cycleStartSeq !== undefined) {
          const nextCycle = Number(msg.cycleStartSeq)
          if (currentCycleRef.current === null || nextCycle > currentCycleRef.current) {
            handleNewCycle(nextCycle, {
              nextMatch: msg.match || null,
              nextScoreboard: msg.scoreboard || null,
            })
          }
          return
        }

        if (msg.type === 'snapshot') {
          const snapCycle =
            msg.match?.cycleStartSeq !== undefined
              ? Number(msg.match.cycleStartSeq)
              : msg.scoreboard?.cycleStartSeq !== undefined
                ? Number(msg.scoreboard.cycleStartSeq)
                : null

          if (snapCycle !== null && currentCycleRef.current !== null && snapCycle > currentCycleRef.current) {
            handleNewCycle(snapCycle, {
              nextMatch: msg.match || null,
              nextScoreboard: msg.scoreboard || null,
            })
          } else {
            if (snapCycle !== null && currentCycleRef.current === null) {
              currentCycleRef.current = snapCycle
            }
            if (msg.match) setMatch(msg.match)
            if (msg.scoreboard) setScoreboard(msg.scoreboard)
          }

          if (msg.scoreboard && typeof msg.scoreboard.lastSeq === 'number' && msg.scoreboard.lastSeq > lastSeqRef.current) {
            lastSeqRef.current = msg.scoreboard.lastSeq
            writeLastSeq(matchId, lastSeqRef.current)
          }
          return
        }

        if (msg.type === 'ball') {
          const seq = Number(msg.seq)
          const wasNewLive = seq > lastSeqRef.current
          if (wasNewLive) {
            lastSeqRef.current = seq
            writeLastSeq(matchId, seq)
          }

          const ballCycle =
            msg.scoreboard?.cycleStartSeq !== undefined ? Number(msg.scoreboard.cycleStartSeq) : null
          const isNewCycle =
            ballCycle !== null && currentCycleRef.current !== null && ballCycle > currentCycleRef.current

          if (ballCycle !== null && currentCycleRef.current === null) {
            currentCycleRef.current = ballCycle
          }

          if (isNewCycle) {
            handleNewCycle(ballCycle, {
              keepBall: msg,
              nextScoreboard: msg.scoreboard || null,
            })
            return
          }

          if (msg.scoreboard) setScoreboard(msg.scoreboard)

          setBalls((prev) => {
            if (prev.some((b) => b.seq === seq)) return prev
            const next = [...prev, msg]
            next.sort((a, b) => a.seq - b.seq)
            return next.length > MAX_BALLS_KEPT ? next.slice(-MAX_BALLS_KEPT) : next
          })

          if (wasNewLive && msg.isWicket) {
            const dismissalText = msg.wicketType === 'run out'
              ? `WICKET! ${msg.dismissedBatter || msg.batter} (run out) — bowler ${msg.bowler}`
              : `WICKET! ${msg.dismissedBatter || msg.batter} (${msg.wicketType || 'out'}) — bowled by ${msg.bowler}`
            setWicketAlert({
              seq,
              text: dismissalText,
            })
            if (
              typeof window !== 'undefined' &&
              'Notification' in window &&
              window.Notification.permission === 'granted'
            ) {
              try {
                new window.Notification('Krikbuzz Live — Wicket!', {
                  body: `${msg.dismissedBatter || msg.batter} is out (${msg.wicketType || 'wicket'}) off ${msg.bowler}.`,
                })
              } catch {
                // ignore notification errors
              }
            }
          }
          return
        }

        if (msg.type === 'commentary') {
          setBalls((prev) =>
            prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b))
          )
          return
        }

        if (msg.type === 'chat' && msg.message) {
          if (
            msg.message.cycle !== undefined &&
            currentCycleRef.current !== null &&
            Number(msg.message.cycle) < currentCycleRef.current
          ) {
            return
          }
          setChatMessages((prev) => {
            if (prev.some((m) => m.id === msg.message.id)) return prev
            const next = [...prev, msg.message]
            return next.length > MAX_CHAT_KEPT ? next.slice(-MAX_CHAT_KEPT) : next
          })
          return
        }

        if (msg.type === 'leaderboard' && Array.isArray(msg.leaderboard)) {
          if (
            msg.cycle !== undefined &&
            currentCycleRef.current !== null &&
            Number(msg.cycle) < currentCycleRef.current
          ) {
            return
          }
          setLeaderboard(msg.leaderboard)
          return
        }

        if (msg.type === 'summary' && Array.isArray(msg.highlights)) {
          if (
            msg.cycle !== undefined &&
            currentCycleRef.current !== null &&
            Number(msg.cycle) !== currentCycleRef.current
          ) {
            return
          }
          setInningsSummary(msg)
        }
      })

      ws.addEventListener('close', () => {
        if (cancelledRef.current) return
        const attempt = retryCountRef.current + 1
        retryCountRef.current = attempt
        setConnectionState(attempt > 5 ? 'offline' : 'reconnecting')
        const delay = Math.min(10_000, 1000 * 2 ** Math.min(attempt - 1, 4))
        reconnectTimerRef.current = window.setTimeout(connectWs, delay)
      })

      ws.addEventListener('error', () => {
        // close event handles reconnect
      })
    }

    const hydrate = async () => {
      try {
        // Fast initial render: fetch match + scoreboard + latest 30 balls only
        // (avoids downloading the entire historical balls?since=0 payload on load).
        const matchData = await api.getMatch(matchId)
        if (cancelledRef.current) return

        const initialCycle = Number(matchData.match?.cycleStartSeq || 0)
        currentCycleRef.current = initialCycle
        setMatch(matchData.match)
        setScoreboard(matchData.scoreboard)
        const serverSummaries = Array.isArray(matchData.summaries) ? matchData.summaries : []
        setInningsSummary(serverSummaries.length > 0 ? serverSummaries[serverSummaries.length - 1] : null)
        setUsingCache(false)
        setError(null)
        hydrateAttempts = 0

        const recentBalls = Array.isArray(matchData.recentBalls) ? matchData.recentBalls : []
        const latestSeq = recentBalls.reduce((max, b) => Math.max(max, Number(b.seq)), 0)
        // Trust the server's actual sequence on hydration so a stale localStorage cursor
        // (e.g. after a DB reset or testing) can never freeze or skip live deliveries.
        const serverSeq = Math.max(latestSeq, Number(matchData.scoreboard?.lastSeq || 0))
        lastSeqRef.current = serverSeq
        setBalls(recentBalls.slice(-MAX_BALLS_KEPT))
        writeLastSeq(matchId, lastSeqRef.current)
        writeCachedSnapshot(matchId, {
          match: matchData.match,
          scoreboard: matchData.scoreboard,
          balls: recentBalls.slice(-20),
          savedAt: new Date().toISOString(),
        })
        setLoading(false)
        connectWs()

        // Non-blocking background hydration for Chat and Leaderboard tabs.
        syncChatAndLeaderboard()
      } catch {
        if (cancelledRef.current) return
        const cached = readCachedSnapshot(matchId)
        if (cached && cached.match && cached.scoreboard) {
          setMatch(cached.match)
          setScoreboard(cached.scoreboard)
          setBalls(Array.isArray(cached.balls) ? cached.balls : [])
          setUsingCache(true)
          setError(null)
        } else {
          setError("Can't reach the server. Retrying...")
        }
        setLoading(false)
        setConnectionState('offline')
        hydrateAttempts += 1
        const retryDelay = Math.min(15_000, 2000 * 2 ** Math.min(hydrateAttempts - 1, 3))
        hydrateTimer = window.setTimeout(hydrate, retryDelay)
      }
    }

    hydrate()

    return () => {
      cancelledRef.current = true
      if (hydrateTimer) {
        window.clearTimeout(hydrateTimer)
        hydrateTimer = null
      }
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [matchId, reloadKey])

  return {
    match,
    scoreboard,
    balls,
    chatMessages,
    leaderboard,
    setLeaderboard,
    previousLeaderboard,
    previousCycle,
    cycleResetVersion,
    inningsSummary,
    wicketAlert,
    clearWicketAlert: () => setWicketAlert(null),
    usingCache,
    connectionState,
    loading,
    error,
  }
}
