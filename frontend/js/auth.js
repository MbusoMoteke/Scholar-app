// ── Load Supabase from CDN ────────────────────────────
let _supabase = null

function getSupabase() {
  if (_supabase) return _supabase
  if (!window.SUPABASE_URL || !window.SUPABASE_ANON_KEY) {
    console.error('Supabase config missing in config.js')
    return null
  }
  _supabase = window.supabase.createClient(
    window.SUPABASE_URL,
    window.SUPABASE_ANON_KEY,
    {
      auth: {
        flowType: 'implicit',
        detectSessionInUrl: true,
        persistSession: true,
        storage: window.localStorage,
      }
    }
  )
  return _supabase
}

// ── Session helpers ───────────────────────────────────
async function getSession() {
  const sb = getSupabase()
  if (!sb) return null
  const { data: { session } } = await sb.auth.getSession()
  return session
}

async function getUser() {
  const session = await getSession()
  return session?.user || null
}

// ── Guard: redirect to login if not signed in ─────────
async function requireAuth() {
  const session = await getSession()
  if (!session) {
    window.location.href = '/pages/login.html'
    return null
  }
  return session
}

// ── Guard: redirect to dashboard if already signed in ─
async function redirectIfAuthed() {
  const session = await getSession()
  if (session) window.location.href = '/pages/dashboard.html'
}

// ── Sign out ──────────────────────────────────────────
async function signOut() {
  const sb = getSupabase()
  if (sb) await sb.auth.signOut()
  window.location.href = '/pages/login.html'
}

// ── Sign in with email/password ───────────────────────
async function signInWithEmail(email, password) {
  const sb = getSupabase()
  const { data, error } = await sb.auth.signInWithPassword({ email, password })
  return { data, error }
}

// ── Sign up with email/password ───────────────────────
async function signUpWithEmail(email, password, fullName) {
  const sb = getSupabase()
  const { data, error } = await sb.auth.signUp({
    email, password,
    options: { data: { full_name: fullName } }
  })
  return { data, error }
}

// ── Sign in with Google (implicit flow) ───────────────
async function signInWithGoogle() {
  const sb = getSupabase()
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin + '/pages/auth-callback.html',
      skipBrowserRedirect: false,
    }
  })
  if (error) console.error('Google OAuth error:', error.message)
}

// ── Inject user info into sidebar ────────────────────
async function injectUserInSidebar(session) {
  const user = session?.user
  if (!user) return

  const name   = user.user_metadata?.full_name || user.user_metadata?.name || user.email.split('@')[0]
  const avatar = user.user_metadata?.avatar_url || null
  const initials = name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2)

  await new Promise(r => setTimeout(r, 50))

  const footer = document.querySelector('.sidebar-footer')
  if (!footer) return

  const userEl = document.createElement('div')
  userEl.style.cssText = `
    display:flex; align-items:center; gap:10px;
    padding:8px 12px; border-radius:8px; margin-bottom:4px;
    background:var(--bg-2); border:1px solid var(--border);
  `
  userEl.innerHTML = `
    ${avatar
      ? `<img src="${avatar}" style="width:28px;height:28px;border-radius:50%;object-fit:cover;flex-shrink:0" />`
      : `<div style="width:28px;height:28px;border-radius:50%;background:var(--accent-dim);
              border:1px solid var(--accent-2);color:var(--accent);font-size:11px;font-weight:600;
              display:flex;align-items:center;justify-content:center;flex-shrink:0">${initials}</div>`
    }
    <div style="min-width:0;flex:1">
      <div style="font-size:12px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${name}</div>
      <div style="font-size:10px;color:var(--text-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${user.email}</div>
    </div>
    <button onclick="signOut()" title="Sign out"
      style="background:none;border:none;cursor:pointer;color:var(--text-3);font-size:14px;flex-shrink:0;padding:2px"
      onmouseover="this.style.color='var(--red)'" onmouseout="this.style.color='var(--text-3)'">⏏</button>
  `
  footer.insertBefore(userEl, footer.firstChild)
}
