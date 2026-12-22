import { AuthForm } from '../components/AuthForm'

export function AuthPage({ mode, onAuth, onNavigate }) {
  const isSignup = mode === 'signup'
  const switchHref = isSignup ? '/login' : '/signup'

  const handleSwitchClick = (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    onNavigate(switchHref)
  }

  return (
    <div className="auth-page">
      <div className="auth-page-card">
        <div className="auth-brand">
          <div className="brand-mark" aria-hidden="true">
            KB
          </div>
          <div>
            <div className="brand-name">Krikbuzz Live</div>
            <div className="brand-sub">Realtime Match Centre</div>
          </div>
        </div>

        <div className="auth-page-head">
          <h1>{isSignup ? 'Create your account' : 'Welcome back'}</h1>
          <p className="panel-sub">
            {isSignup
              ? 'Sign up to watch the live match, predict overs, chat, and ask AI.'
              : 'Log in to enter the live match centre.'}
          </p>
        </div>

        <AuthForm key={mode} mode={mode} onAuth={onAuth} idPrefix={`page-${mode}`} />

        <p className="modal-switch">
          {isSignup ? 'Already have an account? ' : 'New to Krikbuzz Live? '}
          <a href={switchHref} className="link-btn" onClick={handleSwitchClick}>
            {isSignup ? 'Log in' : 'Sign up'}
          </a>
        </p>
      </div>
    </div>
  )
}
