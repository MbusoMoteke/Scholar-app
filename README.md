# Scholar — AI Study Platform (with Auth)

## Setup (4 steps)

### 1. Add your keys to server/.env
```
OPENAI_API_KEY=sk-...
SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_ANON_KEY=eyJ...
SUPABASE_SERVICE_ROLE_KEY=eyJ...
```

### 2. Add your Supabase keys to frontend/js/config.js
```js
window.SUPABASE_URL      = 'https://xxxx.supabase.co'
window.SUPABASE_ANON_KEY = 'eyJ...'
```
(The anon key is safe to put in the browser — it has limited permissions)

### 3. Set up Google OAuth in Supabase
- Supabase dashboard → Authentication → Providers → Google → Enable
- Add your Google Client ID and Secret
- Set redirect URL to: http://localhost:3000/auth/callback

### 4. Start the server
```bash
cd server
npm install
npm start
```
Then open: http://localhost:3000

## File structure
```
scholar-auth/
├── frontend/
│   ├── pages/
│   │   ├── login.html          ← sign in page
│   │   ├── signup.html         ← register page
│   │   ├── auth-callback.html  ← OAuth redirect handler
│   │   ├── dashboard.html
│   │   ├── upload.html
│   │   ├── chat.html           ← real GPT-4o, auth protected
│   │   ├── flashcards.html
│   │   └── quiz.html
│   ├── css/style.css
│   └── js/
│       ├── config.js    ← put your Supabase public keys here
│       ├── auth.js      ← all auth logic
│       └── shared.js    ← sidebar, utilities
└── server/
    ├── server.js        ← Express proxy (OpenAI + Supabase verify)
    ├── .env             ← secret keys (never commit this)
    └── package.json
```
