import { useEffect, useState } from 'react'
import { AuthForm } from './AuthForm'

export function AuthModal({ open, initialMode = 'login', onClose, onAuth }) {
  const [mode, setMode] = useState(initialMode)

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal-card">
        <div className="modal-header">
          <h2 id="auth-modal-title">{mode === 'signup' ? 'Create account' : 'Log in'}</h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label="Close sign-in dialog"
          >
            ✕
          </button>
        </div>

        <AuthForm key={mode} mode={mode} onAuth={onAuth} onSuccess={onClose} idPrefix="modal-auth" />

        <p className="modal-switch">
          {mode === 'signup' ? 'Already have an account? ' : 'New to Krikbuzz Live? '}
          <button
            type="button"
            className="link-btn"
            onClick={() => setMode(mode === 'signup' ? 'login' : 'signup')}
          >
            {mode === 'signup' ? 'Log in' : 'Sign up'}
          </button>
        </p>
      </div>
    </div>
  )
}
