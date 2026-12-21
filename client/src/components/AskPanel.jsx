import { useRef, useState } from 'react'
import { api } from '../api'

const SUGGESTIONS = [
  'Who is the top scorer?',
  'What is the current score?',
  'Who has the most wickets?',
  'What was the last ball?',
  'What is the weather at the stadium?',
]

const SOURCE_LABELS = {
  llm: 'AI · Grounded',
  deterministic: 'Verified match data',
  refusal: 'Refused — not in match data',
}

function getSpeechRecognition() {
  if (typeof window === 'undefined') return null
  return window.SpeechRecognition || window.webkitSpeechRecognition || null
}

export function AskPanel({ matchId }) {
  const [question, setQuestion] = useState('')
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(false)
  const [listening, setListening] = useState(false)
  const [error, setError] = useState(null)
  const recognitionRef = useRef(null)
  const voiceSupported = Boolean(getSpeechRecognition())

  const submitQuestion = async (rawQ) => {
    const q = rawQ.trim()
    if (!q || loading) return

    setError(null)
    setLoading(true)
    setQuestion('')
    const entryId = Date.now()
    setHistory((prev) => [...prev, { id: entryId, question: q, answer: null, source: null }])

    try {
      const data = await api.askMatch(matchId, q)
      setHistory((prev) =>
        prev.map((item) =>
          item.id === entryId ? { ...item, answer: data.answer, source: data.source || 'deterministic' } : item
        )
      )
    } catch (err) {
      setError(err.message || 'Failed to ask match')
      setHistory((prev) => prev.filter((item) => item.id !== entryId))
    } finally {
      setLoading(false)
    }
  }

  const handleVoiceToggle = () => {
    const SpeechRec = getSpeechRecognition()
    if (!SpeechRec) return

    if (listening && recognitionRef.current) {
      recognitionRef.current.stop()
      setListening(false)
      return
    }

    setError(null)
    const recognition = new SpeechRec()
    recognition.lang = 'en-IN'
    recognition.interimResults = false
    recognition.maxAlternatives = 1

    recognition.onstart = () => setListening(true)
    recognition.onend = () => setListening(false)
    recognition.onerror = () => {
      setListening(false)
      setError('Could not capture voice input. Please try typing or check mic permissions.')
    }
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || ''
      if (transcript.trim()) {
        submitQuestion(transcript)
      }
    }

    recognitionRef.current = recognition
    recognition.start()
  }

  return (
    <div className="card">
      <div className="panel-heading">
        <div>
          <h2>Ask the match</h2>
          <p className="panel-sub">Strictly grounded in stored ball data — refuses anything unknown</p>
        </div>
      </div>

      <div className="chip-row" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            type="button"
            className="suggest-chip"
            onClick={() => submitQuestion(s)}
            disabled={loading}
          >
            {s}
          </button>
        ))}
      </div>

      <div className="messages-box" aria-live="polite" aria-label="Ask the match conversation">
        {history.length === 0 ? (
          <div className="empty-state">
            Ask about the score, top scorer, wickets, extras, run rate, overs, or a player&apos;s stats.
          </div>
        ) : (
          history.map((item) => (
            <div key={item.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="ask-bubble q">{item.question}</div>
              <div className="ask-bubble a">
                {item.answer ? (
                  <>
                    <div>{item.answer}</div>
                    {item.source && (
                      <span className={`source-tag ${item.source}`}>
                        {SOURCE_LABELS[item.source] || item.source}
                      </span>
                    )}
                  </>
                ) : (
                  <span style={{ color: 'var(--text-soft)', fontStyle: 'italic' }}>
                    Checking stored match data…
                  </span>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}

      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault()
          submitQuestion(question)
        }}
      >
        <label htmlFor="ask-input" className="sr-only">
          Question about the match
        </label>
        <input
          id="ask-input"
          type="text"
          className="text-input"
          placeholder="Ask about this match…"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          maxLength={300}
          disabled={loading}
        />
        {voiceSupported && (
          <button
            type="button"
            className={`btn ${listening ? 'btn-primary' : ''}`}
            onClick={handleVoiceToggle}
            disabled={loading}
            aria-label={listening ? 'Stop voice input' : 'Ask using voice'}
            aria-pressed={listening}
            title={listening ? 'Listening… click to stop' : 'Ask by voice'}
          >
            {listening ? 'Listening…' : '🎤 Voice'}
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={loading || !question.trim()}>
          {loading ? 'Asking…' : 'Ask'}
        </button>
      </form>
    </div>
  )
}
