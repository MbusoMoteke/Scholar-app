require('dotenv').config()
const express  = require('express')
const cors     = require('cors')
const https    = require('https')
const path     = require('path')
const multer   = require('multer')
const { createClient } = require('@supabase/supabase-js')
const ws = require('ws')
const pdfParse = require('pdf-parse/lib/pdf-parse.js')

const app    = express()
const PORT   = process.env.PORT || 3000
const PY_API = process.env.PYTHON_API_URL || 'http://127.0.0.1:8000'
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } })

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  { realtime: { transport: ws } }
)

app.use(cors())
app.use(express.json())
app.use(express.static(path.join(__dirname, '..', 'frontend')))

app.get('/health', (req, res) => res.json({ ok: true }))

async function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim()
  if (!token) return res.status(401).json({ error: 'No auth token' })
  console.log('Verifying token:', token.slice(0, 20) + '...')
  const { data: { user }, error } = await supabase.auth.getUser(token)
  console.log('User:', user?.email || 'none', '| Error:', error?.message || 'none')
  if (error || !user) return res.status(401).json({ error: error?.message || 'Invalid or expired session' })
  req.user = user
  next()
}

app.get('/auth/callback', (req, res) => {
  res.redirect('/pages/auth-callback.html')
})

app.get('/me', requireAuth, (req, res) => {
  const { id, email, user_metadata } = req.user
  res.json({
    id, email,
    name:   user_metadata?.full_name || user_metadata?.name || email.split('@')[0],
    avatar: user_metadata?.avatar_url || null,
  })
})

app.post('/upload', requireAuth, upload.single('file'), async (req, res) => {
  try {
    const file   = req.file
    const userId = req.user.id
    if (!file) return res.status(400).json({ error: 'No file provided' })

    const filePath = `${userId}/${Date.now()}_${file.originalname}`
    const { error: storageError } = await supabase.storage
      .from('documents')
      .upload(filePath, file.buffer, { contentType: file.mimetype, upsert: false })

    if (storageError) throw storageError

    const { data: doc, error: dbError } = await supabase
      .from('documents')
      .insert({
        user_id:   userId,
        title:     file.originalname,
        file_path: filePath,
        file_type: file.mimetype,
        file_size: file.size,
        status:    'processing',
      })
      .select()
      .single()

    if (dbError) throw dbError

    // Trigger async processing in Python RAG API
    fetch(`${PY_API}/process`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': req.headers.authorization,
      },
      body: JSON.stringify({
        document_id: doc.id,
        file_path:   filePath,
        file_type:   file.mimetype,
      }),
    }).then(r => r.json())
      .then(d => console.log('Processing result:', d))
      .catch(e => console.error('Processing error:', e.message))

    res.json({ ok: true, document: doc })
  } catch (err) {
    console.error('Upload error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

app.get('/documents', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('documents')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })

  if (error) return res.status(500).json({ error: error.message })
  res.json({ documents: data })
})

app.delete('/documents/:id', requireAuth, async (req, res) => {
  const { id } = req.params
  const userId = req.user.id

  const { data: doc, error: fetchError } = await supabase
    .from('documents')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .single()

  if (fetchError || !doc) return res.status(404).json({ error: 'Document not found' })

  await supabase.storage.from('documents').remove([doc.file_path])

  const { error } = await supabase.from('documents').delete().eq('id', id)
  if (error) return res.status(500).json({ error: error.message })

  res.json({ ok: true })
})

app.post('/chat', requireAuth, async (req, res) => {
  console.log('=== CHAT REQUEST (RAG) ===')
  const { messages, documentTitle, documentId } = req.body

  if (!messages || !Array.isArray(messages))
    return res.status(400).json({ error: 'messages array required' })

  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  try {
    // Forward to Python RAG API which handles retrieval + streaming
    const pyRes = await fetch(`${PY_API}/rag-chat`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': req.headers.authorization,
      },
      body: JSON.stringify({ messages, document_id: documentId, document_title: documentTitle }),
    })

    if (!pyRes.ok) {
      const err = await pyRes.json().catch(() => ({ detail: 'RAG API error' }))
      res.write(`data: ${JSON.stringify({ error: err.detail || 'RAG API error' })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // Stream the response from Python directly to browser
    const reader = pyRes.body.getReader()
    const decoder = new TextDecoder()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      res.write(chunk)
    }

    res.end()

  } catch (err) {
    console.error('RAG chat error:', err.message)
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }
})


app.post('/quiz/generate', requireAuth, async (req, res) => {
  console.log('=== QUIZ GENERATE REQUEST ===')
  const { documentTitle, questionCount = 5, documentId } = req.body

  if (!documentTitle || !documentId)
    return res.status(400).json({ error: 'documentTitle and documentId required' })

  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey || apiKey === 'sk-your-key-here')
    return res.status(500).json({ error: 'OPENAI_API_KEY not set' })

  try {
    // ── 1. Get document file path from database ──────────
    const { data: doc, error: dbError } = await supabase
      .from('documents')
      .select('file_path, file_type')
      .eq('id', documentId)
      .eq('user_id', req.user.id)
      .single()

    if (dbError || !doc) throw new Error('Document not found')

    // ── 2. Download file from Supabase Storage ───────────
    console.log('Downloading file:', doc.file_path)
    const { data: fileData, error: storageError } = await supabase.storage
      .from('documents')
      .download(doc.file_path)

    if (storageError) throw new Error('Failed to download file: ' + storageError.message)

    // ── 3. Extract text from PDF ─────────────────────────
    let documentText = ''
    const arrayBuffer = await fileData.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)

    if (doc.file_type === 'application/pdf') {
      console.log('Extracting text from PDF...')
      const pdfData = await pdfParse(buffer)
      documentText  = pdfData.text
      console.log('Extracted', documentText.length, 'characters')
    } else {
      // For non-PDF files use raw text
      documentText = buffer.toString('utf-8')
    }

    // Trim to avoid token limits (keep first ~6000 words)
    const words = documentText.split(/\s+/)
    if (words.length > 6000) {
      documentText = words.slice(0, 6000).join(' ') + '\n\n[Content truncated...]'
    }

    if (!documentText.trim()) throw new Error('Could not extract text from document')

    // ── 4. Generate quiz with GPT-4o ─────────────────────
    const prompt = `You are a university exam question generator.

Based on the following document content, generate exactly ${questionCount} multiple-choice questions.

DOCUMENT CONTENT:
---
${documentText}
---

Rules:
- Questions must be based ONLY on the content above
- Each question must have exactly 4 options (A, B, C, D)
- Only one option is correct
- Questions should test understanding, not just memory
- Include a brief explanation for the correct answer
- Questions should vary in difficulty

Respond ONLY with a valid JSON array, no markdown, no extra text:
[
  {
    "question": "Question text here?",
    "options": ["Option A", "Option B", "Option C", "Option D"],
    "correct": 0,
    "explanation": "Brief explanation of why this answer is correct."
  }
]

"correct" is the zero-based index of the correct option (0=A, 1=B, 2=C, 3=D).`

    const payload = JSON.stringify({
      model: 'gpt-4o',
      max_tokens: 2048,
      temperature: 0.7,
      messages: [{ role: 'user', content: prompt }],
    })

    const options = {
      hostname: 'api.openai.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'Authorization':  `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    }

    const openaiReq = https.request(options, (openaiRes) => {
      let data = ''
      openaiRes.on('data', chunk => data += chunk.toString())
      openaiRes.on('end', () => {
        try {
          const parsed   = JSON.parse(data)

          if (parsed.error) throw new Error(parsed.error.message)

          const content  = parsed.choices?.[0]?.message?.content || ''
          console.log('Raw quiz response:', content.slice(0, 150))
          const clean    = content.replace(/```json|```/g, '').trim()
          const questions = JSON.parse(clean)
          if (!Array.isArray(questions)) throw new Error('Response is not an array')
          console.log('Generated', questions.length, 'questions from real content')
          res.json({ ok: true, questions })
        } catch (err) {
          console.error('Quiz parse error:', err.message)
          res.status(500).json({ error: 'Failed to parse quiz: ' + err.message })
        }
      })
    })

    openaiReq.on('error', err => {
      console.error('OpenAI quiz error:', err.message)
      res.status(502).json({ error: 'OpenAI unreachable' })
    })

    openaiReq.write(payload)
    openaiReq.end()

  } catch (err) {
    console.error('Quiz generate error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

app.post('/flashcards/generate', requireAuth, async (req, res) => {
  console.log('=== FLASHCARD GENERATE REQUEST ===')
  const { documentId, documentTitle, cardCount = 10 } = req.body

  if (!documentId || !documentTitle)
    return res.status(400).json({ error: 'documentId and documentTitle required' })

  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey || apiKey === 'sk-your-key-here')
    return res.status(500).json({ error: 'OPENAI_API_KEY not set' })

  try {
    // 1. Get file path
    const { data: doc, error: dbError } = await supabase
      .from('documents')
      .select('file_path, file_type')
      .eq('id', documentId)
      .eq('user_id', req.user.id)
      .single()

    if (dbError || !doc) throw new Error('Document not found')

    // 2. Download from storage
    const { data: fileData, error: storageError } = await supabase.storage
      .from('documents')
      .download(doc.file_path)

    if (storageError) throw new Error('Failed to download: ' + storageError.message)

    // 3. Extract text
    let documentText = ''
    const buffer = Buffer.from(await fileData.arrayBuffer())

    if (doc.file_type === 'application/pdf') {
      const pdfData = await pdfParse(buffer)
      documentText  = pdfData.text
    } else {
      documentText = buffer.toString('utf-8')
    }

    const words = documentText.split(/\s+/)
    if (words.length > 6000) {
      documentText = words.slice(0, 6000).join(' ') + '\n\n[Content truncated...]'
    }

    if (!documentText.trim()) throw new Error('Could not extract text from document')

    console.log('Extracted', documentText.length, 'chars, generating', cardCount, 'flashcards')

    // 4. Generate flashcards with GPT-4o
    const prompt = `You are a university study assistant creating flashcards.

Based on the following document content, generate exactly ${cardCount} flashcards covering the most important concepts, definitions, formulas, and key facts.

DOCUMENT CONTENT:
---
${documentText}
---

Rules:
- Front: a clear, concise question or term
- Back: a complete but concise answer or definition
- Focus on key concepts, definitions, formulas, and important facts
- Vary between definitions, conceptual questions, and application questions
- Base everything ONLY on the document content above

Respond ONLY with a valid JSON array, no markdown, no extra text:
[
  {
    "front": "Question or term here",
    "back": "Answer or definition here"
  }
]`

    const payload = JSON.stringify({
      model: 'gpt-4o',
      max_tokens: 3000,
      temperature: 0.5,
      messages: [{ role: 'user', content: prompt }],
    })

    const options = {
      hostname: 'api.openai.com',
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type':   'application/json',
        'Authorization':  `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(payload),
      },
    }

    const openaiReq = https.request(options, (openaiRes) => {
      let data = ''
      openaiRes.on('data', chunk => data += chunk.toString())
      openaiRes.on('end', async () => {
        try {
          const parsed  = JSON.parse(data)
          if (parsed.error) throw new Error(parsed.error.message)
          const text    = parsed.choices?.[0]?.message?.content || ''
          const clean   = text.replace(/```json|```/g, '').trim()
          const cards   = JSON.parse(clean)
          if (!Array.isArray(cards)) throw new Error('Response is not an array')

          console.log('Generated', cards.length, 'flashcards')

          // 5. Save to database
          const rows = cards.map(c => ({
            user_id:     req.user.id,
            document_id: documentId,
            front:       c.front,
            back:        c.back,
            due_date:    new Date().toISOString(),
          }))

          const { error: insertError } = await supabase
            .from('flashcards')
            .insert(rows)

          if (insertError) console.error('Insert error:', insertError.message)

          res.json({ ok: true, cards })
        } catch (err) {
          console.error('Flashcard parse error:', err.message)
          res.status(500).json({ error: 'Failed to parse flashcards: ' + err.message })
        }
      })
    })

    openaiReq.on('error', err => {
      res.status(502).json({ error: 'OpenAI unreachable' })
    })

    openaiReq.write(payload)
    openaiReq.end()

  } catch (err) {
    console.error('Flashcard generate error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

app.get('/flashcards', requireAuth, async (req, res) => {
  const { document_id } = req.query
  let query = supabase
    .from('flashcards')
    .select('*')
    .eq('user_id', req.user.id)
    .order('due_date', { ascending: true })

  if (document_id) query = query.eq('document_id', document_id)

  const { data, error } = await query
  if (error) return res.status(500).json({ error: error.message })
  res.json({ flashcards: data })
})

app.patch('/flashcards/:id', requireAuth, async (req, res) => {
  const { id } = req.params
  const { rating } = req.body // 'again' | 'hard' | 'good' | 'easy'

  // SM-2 spaced repetition algorithm
  const { data: card, error: fetchError } = await supabase
    .from('flashcards')
    .select('*')
    .eq('id', id)
    .eq('user_id', req.user.id)
    .single()

  if (fetchError || !card) return res.status(404).json({ error: 'Card not found' })

  let { ease_factor, interval_days, review_count } = card

  const ratingMap = { again: 0, hard: 1, good: 2, easy: 3 }
  const q = ratingMap[rating] ?? 2

  if (q < 2) {
    interval_days = 1
  } else {
    if (review_count === 0)      interval_days = 1
    else if (review_count === 1) interval_days = 3
    else                         interval_days = Math.round(interval_days * ease_factor)
  }

  ease_factor = Math.max(1.3, ease_factor + 0.1 - (3 - q) * (0.08 + (3 - q) * 0.02))
  review_count += 1

  const due_date = new Date()
  due_date.setDate(due_date.getDate() + interval_days)

  const { error } = await supabase
    .from('flashcards')
    .update({ ease_factor, interval_days, review_count, due_date: due_date.toISOString() })
    .eq('id', id)

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, interval_days })
})

app.delete('/flashcards/:id', requireAuth, async (req, res) => {
  const { error } = await supabase
    .from('flashcards')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

app.get('/stats', requireAuth, async (req, res) => {
  const userId = req.user.id

  try {
    // Documents count
    const { data: docs } = await supabase
      .from('documents')
      .select('id, status, created_at')
      .eq('user_id', userId)

    // Flashcards
    const { data: cards } = await supabase
      .from('flashcards')
      .select('id, due_date, interval_days, review_count, created_at')
      .eq('user_id', userId)

    // Quiz attempts (we'll add this table later, return 0 for now)
    const now = new Date()
    const dueCards = (cards || []).filter(c => new Date(c.due_date) <= now)
    const masteredCards = (cards || []).filter(c => c.interval_days >= 7)

    // Build activity for last 7 days (cards reviewed per day)
    const activity = []
    for (let i = 6; i >= 0; i--) {
      const day = new Date()
      day.setDate(day.getDate() - i)
      const dayStr = day.toISOString().split('T')[0]
      const label  = day.toLocaleDateString('en-US', { weekday: 'short' })
      // Count cards that were reviewed on this day (review_count > 0 and created on this day as proxy)
      const count  = (cards || []).filter(c => {
        const created = c.created_at?.split('T')[0]
        return created === dayStr
      }).length
      activity.push({ day: label, val: count })
    }

    // Get streak data
    const streakRes = await supabase
      .from('study_sessions')
      .select('created_at')
      .eq('user_id', userId)
      .gte('created_at', new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString())
      .order('created_at', { ascending: false })

    const sessions  = streakRes.data || []
    const studyDays = new Set(sessions.map(s => s.created_at.split('T')[0]))
    let streak = 0
    const today = new Date()
    for (let i = 0; i < 60; i++) {
      const day = new Date(today)
      day.setDate(today.getDate() - i)
      const dayStr = day.toISOString().split('T')[0]
      if (studyDays.has(dayStr)) streak++
      else if (i > 0) break
    }

    res.json({
      documents: {
        total:      (docs || []).length,
        ready:      (docs || []).filter(d => d.status === 'ready').length,
        processing: (docs || []).filter(d => d.status === 'processing').length,
      },
      flashcards: {
        total:    (cards || []).length,
        due:      dueCards.length,
        mastered: masteredCards.length,
      },
      activity,
      streak,
      user: {
        name:   req.user.user_metadata?.full_name || req.user.user_metadata?.name || req.user.email.split('@')[0],
        email:  req.user.email,
        avatar: req.user.user_metadata?.avatar_url || null,
      }
    })
  } catch (err) {
    console.error('Stats error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

app.post('/quiz/attempts', requireAuth, async (req, res) => {
  const { document_id, document_title, score, total, percentage, questions, answers } = req.body

  if (!document_id || score === undefined || !total)
    return res.status(400).json({ error: 'Missing required fields' })

  const { data, error } = await supabase
    .from('quiz_attempts')
    .insert({
      user_id:        req.user.id,
      document_id,
      document_title,
      score,
      total,
      percentage,
      questions,
      answers,
    })
    .select()
    .single()

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, attempt: data })
})

app.get('/quiz/attempts', requireAuth, async (req, res) => {
  const { document_id } = req.query
  let query = supabase
    .from('quiz_attempts')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })

  if (document_id) query = query.eq('document_id', document_id)

  const { data, error } = await query
  if (error) return res.status(500).json({ error: error.message })
  res.json({ attempts: data })
})

app.delete('/quiz/attempts/:id', requireAuth, async (req, res) => {
  const { error } = await supabase
    .from('quiz_attempts')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

app.get('/chat/history/:documentId', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('chat_messages')
    .select('*')
    .eq('user_id', req.user.id)
    .eq('document_id', req.params.documentId)
    .order('created_at', { ascending: true })

  if (error) return res.status(500).json({ error: error.message })
  res.json({ messages: data })
})

app.post('/chat/history', requireAuth, async (req, res) => {
  const { document_id, role, content } = req.body
  if (!document_id || !role || !content)
    return res.status(400).json({ error: 'document_id, role and content required' })

  const { data, error } = await supabase
    .from('chat_messages')
    .insert({ user_id: req.user.id, document_id, role, content })
    .select()
    .single()

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, message: data })
})

app.delete('/chat/history/:documentId', requireAuth, async (req, res) => {
  const { error } = await supabase
    .from('chat_messages')
    .delete()
    .eq('user_id', req.user.id)
    .eq('document_id', req.params.documentId)

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ── Log study activity ────────────────────────────────
app.post('/study/log', requireAuth, async (req, res) => {
  const { activity } = req.body
  if (!activity) return res.status(400).json({ error: 'activity required' })

  const { error } = await supabase
    .from('study_sessions')
    .insert({ user_id: req.user.id, activity })

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ── Get streak + activity data ────────────────────────
app.get('/study/streak', requireAuth, async (req, res) => {
  const userId = req.user.id

  // Get all sessions in last 60 days
  const since = new Date()
  since.setDate(since.getDate() - 60)

  const { data, error } = await supabase
    .from('study_sessions')
    .select('created_at, activity')
    .eq('user_id', userId)
    .gte('created_at', since.toISOString())
    .order('created_at', { ascending: false })

  if (error) return res.status(500).json({ error: error.message })

  const sessions = data || []

  // Build set of unique study days
  const studyDays = new Set(
    sessions.map(s => s.created_at.split('T')[0])
  )

  // Calculate current streak
  let streak = 0
  const today = new Date()
  for (let i = 0; i < 60; i++) {
    const day = new Date(today)
    day.setDate(today.getDate() - i)
    const dayStr = day.toISOString().split('T')[0]
    if (studyDays.has(dayStr)) {
      streak++
    } else if (i > 0) {
      break
    }
  }

  // Build last 7 days activity
  const last7 = []
  for (let i = 6; i >= 0; i--) {
    const day = new Date()
    day.setDate(day.getDate() - i)
    const dayStr  = day.toISOString().split('T')[0]
    const label   = day.toLocaleDateString('en-US', { weekday: 'short' })
    const studied = studyDays.has(dayStr)
    const count   = sessions.filter(s => s.created_at.startsWith(dayStr)).length
    last7.push({ day: label, date: dayStr, studied, count })
  }

  // Total sessions today
  const todayStr    = today.toISOString().split('T')[0]
  const todaySessions = sessions.filter(s => s.created_at.startsWith(todayStr)).length

  res.json({ streak, last7, todaySessions, totalSessions: sessions.length })
})

app.get('/notes', requireAuth, async (req, res) => {
  const { document_id } = req.query
  let query = supabase
    .from('notes')
    .select('*')
    .eq('user_id', req.user.id)
    .order('updated_at', { ascending: false })

  if (document_id) query = query.eq('document_id', document_id)

  const { data, error } = await query
  if (error) return res.status(500).json({ error: error.message })
  res.json({ notes: data })
})

app.post('/notes', requireAuth, async (req, res) => {
  const { document_id, title, content } = req.body
  if (!document_id) return res.status(400).json({ error: 'document_id required' })

  const { data, error } = await supabase
    .from('notes')
    .insert({ user_id: req.user.id, document_id, title: title || 'Untitled note', content: content || '' })
    .select()
    .single()

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, note: data })
})

app.patch('/notes/:id', requireAuth, async (req, res) => {
  const { title, content } = req.body
  const { data, error } = await supabase
    .from('notes')
    .update({ title, content })
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select()
    .single()

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, note: data })
})

app.delete('/notes/:id', requireAuth, async (req, res) => {
  const { error } = await supabase
    .from('notes')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)

  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ── Log study activity ────────────────────────────────
app.post('/study/log', requireAuth, async (req, res) => {
  const { activity, duration_seconds = 0 } = req.body
  if (!activity) return res.status(400).json({ error: 'activity required' })
  const { error } = await supabase
    .from('study_sessions')
    .insert({ user_id: req.user.id, activity, duration_seconds })
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

// ── Get streak + activity data ────────────────────────
app.get('/study/streak', requireAuth, async (req, res) => {
  const userId = req.user.id
  const since = new Date()
  since.setDate(since.getDate() - 60)

  const { data, error } = await supabase
    .from('study_sessions')
    .select('created_at, activity, duration_seconds')
    .eq('user_id', userId)
    .gte('created_at', since.toISOString())
    .order('created_at', { ascending: false })

  if (error) return res.status(500).json({ error: error.message })

  const sessions  = data || []
  const studyDays = new Set(sessions.map(s => s.created_at.split('T')[0]))

  let streak = 0
  const today = new Date()
  for (let i = 0; i < 60; i++) {
    const day = new Date(today)
    day.setDate(today.getDate() - i)
    const dayStr = day.toISOString().split('T')[0]
    if (studyDays.has(dayStr)) streak++
    else if (i > 0) break
  }

  const last7 = []
  for (let i = 6; i >= 0; i--) {
    const day = new Date()
    day.setDate(day.getDate() - i)
    const dayStr  = day.toISOString().split('T')[0]
    const label   = day.toLocaleDateString('en-US', { weekday: 'short' })
    const studied = studyDays.has(dayStr)
    const count   = sessions.filter(s => s.created_at.startsWith(dayStr)).length
    const seconds = sessions.filter(s => s.created_at.startsWith(dayStr)).reduce((sum, s) => sum + (s.duration_seconds || 0), 0)
    last7.push({ day: label, date: dayStr, studied, count, seconds })
  }

  const todayStr      = today.toISOString().split('T')[0]
  const todaySessions = sessions.filter(s => s.created_at.startsWith(todayStr)).length
  const totalSeconds  = sessions.reduce((sum, s) => sum + (s.duration_seconds || 0), 0)

  let daysSinceLastActivity = 999
  if (sessions.length > 0) {
    const lastDate = new Date(sessions[0].created_at)
    daysSinceLastActivity = Math.floor((today.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24))
  }

  res.json({ streak, last7, todaySessions, totalSessions: sessions.length, totalSeconds, daysSinceLastActivity })
})

// ── Deadlines ─────────────────────────────────────────
app.get('/deadlines', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('deadlines')
    .select('*, documents(title)')
    .eq('user_id', req.user.id)
    .order('due_date', { ascending: true })
  if (error) return res.status(500).json({ error: error.message })
  res.json({ deadlines: data })
})

app.post('/deadlines', requireAuth, async (req, res) => {
  const { title, due_date, due_time, document_id } = req.body
  if (!title || !due_date) return res.status(400).json({ error: 'title and due_date required' })
  const { data, error } = await supabase
    .from('deadlines')
    .insert({ user_id: req.user.id, title, due_date, due_time: due_time || null, document_id: document_id || null })
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, deadline: data })
})

app.patch('/deadlines/:id', requireAuth, async (req, res) => {
  const { completed } = req.body
  const { data, error } = await supabase
    .from('deadlines')
    .update({ completed })
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select()
    .single()
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true, deadline: data })
})

app.delete('/deadlines/:id', requireAuth, async (req, res) => {
  const { error } = await supabase
    .from('deadlines')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ ok: true })
})

app.listen(PORT, () => {
  console.log(`\n🎓 Scholar running on http://localhost:${PORT}`)
  console.log(`   Open: http://localhost:${PORT}/pages/login.html\n`)
})
