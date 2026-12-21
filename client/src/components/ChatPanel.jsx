import { useEffect, useRef, useState } from 'react'
import { api } from '../api'

function formatTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function ChatPanel({ matchId, messages, token, user, onRequireAuth }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState(null)
  const [cooldown, setCooldown] = useState(0)
  const endRef = useRef(null)

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [messages.length])

  useEffect(() => {
    if (cooldown <= 0) return undefined
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [cooldown])

  const handleSend = async (e) => {
    e.preventDefault()
    if (!token) {
      onRequireAuth()
      return
    }
    const trimmed = text.trim()
    if (!trimmed) return

    setSending(true)
    setNotice(null)
    try {
      await api.sendChat(matchId, trimmed, token)
      setText('')
    } catch (err) {
      if (err.status === 422) {
        setNotice({
          type: 'warn',
          text: err.data?.reason
            ? `Blocked by moderation: ${err.data.reason}`
            : 'Message blocked by AI moderation.',
        })
      } else if (err.status === 429) {
        const secs = err.retryAfter || Math.ceil((err.data?.retryAfterMs || 5000) / 1000)
        setCooldown(Math.max(1, secs))
        setNotice({
          type: 'warn',
          text: `Rate limit reached (5 messages per 10s). Wait ${Math.max(1, secs)}s.`,
        })
      } else {
        setNotice({ type: 'error', text: err.message || 'Could not send message' })
      }
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="card">
      <div className="panel-heading">
        <div>
          <h2>Fan chat</h2>
          <p className="panel-sub">Realtime · Max 5 msgs / 10s · AI moderated</p>
        </div>
        <span className="panel-sub">{messages.length} msgs</span>
      </div>

      <div className="messages-box" role="log" aria-live="polite" aria-label="Fan chat messages">
        {messages.length === 0 ? (
          <div className="empty-state">No messages yet. Start the banter!</div>
        ) : (
          messages.map((msg) => {
            const own = user && msg.userId === user.id
            return (
              <div key={msg.id} className={`chat-msg ${own ? 'own' : ''}`}>
                <div className="chat-msg-head">
                  <span className="chat-author">{msg.userName}</span>
                  <span>{formatTime(msg.createdAt)}</span>
                </div>
                <p className="chat-text">{msg.text}</p>
              </div>
            )
          })
        )}
        <div ref={endRef} />
      </div>

      {notice && (
        <div className={`alert ${notice.type}`} role="alert">
          {notice.text}
        </div>
      )}

      {user ? (
        <form className="inline-form" onSubmit={handleSend}>
          <label htmlFor="chat-input" className="sr-only">
            Chat message
          </label>
          <input
            id="chat-input"
            type="text"
            className="text-input"
            placeholder="Say something about the match…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={500}
            disabled={sending}
          />
          <button type="submit" className="btn btn-primary" disabled={sending || cooldown > 0 || !text.trim()}>
            {cooldown > 0 ? `Wait ${cooldown}s` : sending ? 'Sending…' : 'Send'}
          </button>
        </form>
      ) : (
        <button type="button" className="btn btn-primary" style={{ width: '100%' }} onClick={onRequireAuth}>
          Log in to join fan chat
        </button>
      )}
    </div>
  )
}
