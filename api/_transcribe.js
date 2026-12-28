// Scribe transcription endpoint. Two input paths:
//
//   (A) Raw audio POST — Content-Type: audio/webm (or similar).
//       Client sends the blob in the body, server pipes it to Deepgram.
//       Capped at 4 MB by the handler.js body-parse middleware (Vercel
//       serverless function limit is 4.5 MB — margin for headers). Suitable
//       for short clips only.
//
//   (B) S3-URL POST — Content-Type: application/json, body { s3Url }.
//       Client has already PUT the audio blob directly to S3 via a presigned
//       URL from /api/scribe-upload-url. We hand Deepgram the presigned GET
//       URL and it fetches the audio out-of-band. No byte transits Vercel,
//       so there's no payload cap at all. This is the path the live scribe
//       uses post-consult — a 20 min consult would 413 on path (A) under
//       Vercel's cap (Dianne Jennison 2026-12-28 incident).
//
// Both paths call Deepgram nova-3-medical en-NZ and return { text }.

const MAX_AUDIO_BYTES = 25 * 1024 * 1024

const DEEPGRAM_PARAMS = {
  model: 'nova-3-medical',
  language: 'en-NZ',
  smart_format: 'true',
  punctuate: 'true',
  diarize: 'true',
  filler_words: 'false',
  numerals: 'true',
  keyterm: 'ACC,NHI,ibuprofen,paracetamol,amoxicillin,fracture,laceration,sprain,contusion,hypertension,diabetes,asthma,ankle,knee,wrist,shoulder,Tere',
}

async function callDeepgram({ apiKey, body, contentType }) {
  const params = new URLSearchParams(DEEPGRAM_PARAMS)
  // One retry on 5xx. Deepgram occasionally 502s under upstream load;
  // without the retry a transient blip loses the whole consult transcript
  // and the provider has to re-type notes. Non-5xx (400 bad audio, 401 auth)
  // fail fast — retrying wouldn't help.
  let r, errText
  for (let attempt = 1; attempt <= 2; attempt++) {
    r = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
      method: 'POST',
      headers: { 'Authorization': `Token ${apiKey}`, 'Content-Type': contentType },
      body,
    })
    if (r.ok) break
    errText = await r.text()
    if (r.status < 500 || attempt === 2) break
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  if (!r.ok) {
    console.error('[transcribe] Deepgram error after retry:', r.status, errText)
    const err = new Error('Transcription unavailable')
    err.status = 502
    throw err
  }
  const data = await r.json()
  return data.results?.channels?.[0]?.alternatives?.[0]?.transcript || ''
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end()
  const apiKey = process.env.DEEPGRAM_API_KEY || process.env.DEEPGRAM_API_SECRET_KEY
  if (!apiKey) return res.status(500).json({ error: 'Deepgram API key not configured' })

  const ct = req.headers['content-type'] || ''
  const isJson = ct.includes('application/json')

  try {
    // ── Path (B) — S3 URL ────────────────────────────────────────────────────
    // handler.js has already parsed the JSON into req.body.
    if (isJson) {
      const { s3Url } = req.body || {}
      if (!s3Url || typeof s3Url !== 'string') {
        return res.status(400).json({ error: 's3Url required' })
      }
      // Defend against SSRF — only accept URLs on our scribe audio bucket.
      // Deepgram fetches whatever URL we tell it, so a compromised or
      // malicious client otherwise lets us be tricked into reading
      // attacker-chosen content and returning the transcript to them.
      try {
        const u = new URL(s3Url)
        if (!/\.amazonaws\.com$/i.test(u.hostname) || !u.pathname.startsWith('/scribe/')) {
          return res.status(400).json({ error: 's3Url not on the scribe bucket' })
        }
      } catch {
        return res.status(400).json({ error: 'invalid s3Url' })
      }

      const text = await callDeepgram({
        apiKey,
        body: JSON.stringify({ url: s3Url }),
        contentType: 'application/json',
      })
      return res.status(200).json({ text })
    }

    // ── Path (A) — raw audio ─────────────────────────────────────────────────
    // Reject oversized uploads before we buffer anything. Content-Length is a
    // hint — the stream check below is authoritative in case a client lies.
    const declaredLen = parseInt(req.headers['content-length'] || '0', 10)
    if (declaredLen > MAX_AUDIO_BYTES) {
      return res.status(413).json({ error: 'Audio payload too large (max 25 MB)' })
    }
    let totalBytes = 0
    const chunks = []
    for await (const chunk of req) {
      totalBytes += chunk.length
      if (totalBytes > MAX_AUDIO_BYTES) {
        return res.status(413).json({ error: 'Audio payload too large (max 25 MB)' })
      }
      chunks.push(chunk)
    }
    const audio = Buffer.concat(chunks)
    if (!audio.length) return res.status(400).json({ error: 'No audio data' })

    const text = await callDeepgram({
      apiKey,
      body: audio,
      contentType: ct || 'audio/webm',
    })
    return res.status(200).json({ text })
  } catch (e) {
    const status = e.status || 500
    console.error('[transcribe]', e.message)
    return res.status(status).json({ error: status === 502 ? 'Transcription unavailable' : 'Server error' })
  }
}
