// ── SIDEBAR ───────────────────────────────────────────
function buildSidebar(activePage) {
  const nav = [
    { href: '../pages/dashboard.html',  label: 'Overview',   icon: '⊞', key: 'dashboard' },
    { href: '../pages/upload.html',     label: 'Materials',  icon: '↑', key: 'upload' },
    { href: '../pages/chat.html',       label: 'Chat Q&A',   icon: '◎', key: 'chat' },
    { href: '../pages/flashcards.html', label: 'Flashcards', icon: '▣', key: 'flashcards' },
    { href: '../pages/quiz.html',       label: 'Quiz',       icon: '✓', key: 'quiz' },
    { href: '../pages/notes.html',      label: 'Notes',      icon: '✏', key: 'notes' },
    { href: '../pages/settings.html',   label: 'Settings',   icon: '⚙', key: 'settings' },
  ]

  const links = nav.map(n => `
    <a href="${n.href}" class="nav-link ${n.key === activePage ? 'active' : ''}">
      <span class="nav-icon">${n.icon}</span>
      ${n.label}
    </a>
  `).join('')

  return `
    <aside class="sidebar">
      <div class="sidebar-logo">
        <div class="logo-icon">🎓</div>
        <span class="logo-name">Scholar</span>
        <span class="logo-badge">β</span>
      </div>
      <nav class="sidebar-nav">${links}</nav>
      <div class="sidebar-footer">
        <div class="streak-badge">
          ⚡ Study streak
          <span class="streak-val" id="sidebar-streak">—</span>
        </div>
      </div>
    </aside>
  `
}

// ── LOG STUDY ACTIVITY ────────────────────────────────
async function logActivity(activity) {
  try {
    const key   = Object.keys(localStorage).find(k => k.includes('-auth-token'))
    if (!key) return
    const token = JSON.parse(localStorage.getItem(key))?.access_token
    if (!token) return

    await fetch('/study/log', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ activity }),
    })
  } catch (e) { /* silent fail */ }
}

// ── LOAD AND SHOW STREAK IN SIDEBAR ──────────────────
async function loadStreakInSidebar() {
  try {
    const key   = Object.keys(localStorage).find(k => k.includes('-auth-token'))
    if (!key) return
    const token = JSON.parse(localStorage.getItem(key))?.access_token
    if (!token) return

    const res  = await fetch('/study/streak', {
      headers: { 'Authorization': `Bearer ${token}` }
    })
    const data = await res.json()
    const el   = document.getElementById('sidebar-streak')
    if (el) el.textContent = data.streak > 0 ? `${data.streak} days` : 'Start today!'
  } catch (e) { /* silent */ }
}

// ── AUTO-RESIZE TEXTAREA ──────────────────────────────
function autoResize(el) {
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 120) + 'px'
}

// ── FORMAT DATE ───────────────────────────────────────
function formatDate() {
  return new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
}

// ── MOCK STREAM ───────────────────────────────────────
async function mockStream(text, onChunk) {
  for (const char of text) {
    await new Promise(r => setTimeout(r, 11))
    onChunk(char)
  }
}

// ── TOAST ─────────────────────────────────────────────
function toast(msg) {
  const el = document.createElement('div')
  el.textContent = msg
  Object.assign(el.style, {
    position: 'fixed', bottom: '24px', right: '24px',
    background: 'var(--bg-2)', border: '1px solid var(--border-hi)',
    color: 'var(--text)', padding: '10px 16px', borderRadius: '10px',
    fontSize: '13px', zIndex: 9999, animation: 'fadeUp 0.2s ease',
    boxShadow: '0 4px 20px rgba(0,0,0,0.4)'
  })
  document.body.appendChild(el)
  setTimeout(() => el.remove(), 2500)
}
