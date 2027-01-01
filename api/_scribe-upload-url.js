// Scribe audio upload presigner.
//
// Returns a short-lived S3 PUT URL (for the browser to upload the MediaRecorder
// blob directly) + a GET URL (for Deepgram to fetch via its URL-mode API).
// Keeps the full audio payload out of Vercel's 4.5 MB serverless function body
// limit, which previously 413'd on any consult longer than ~10 minutes
// (Dianne Jennison 2026-12-28, FUNCTION_PAYLOAD_TOO_LARGE).
//
// Flow:
//   1. Client POSTs { consultationId, contentType } to this endpoint
//   2. Server returns { uploadUrl, downloadUrl, key }
//   3. Client PUTs raw blob to uploadUrl (direct to S3, bypasses Vercel)
//   4. Client POSTs { s3Url: downloadUrl } to /api/transcribe
//   5. /api/transcribe passes downloadUrl to Deepgram's URL mode
//   6. S3 lifecycle rule deletes the object after 24h (set at bucket level)
//
// Required env: SCRIBE_AUDIO_BUCKET (name only, region is AWS_REGION).

import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createClient } from '@supabase/supabase-js'

const REGION       = process.env.AWS_REGION || 'ap-southeast-2'
const BUCKET       = process.env.SCRIBE_AUDIO_BUCKET
const PUT_TTL_SEC  = 10 * 60   // Patient pulls the URL then hits PUT within seconds. 10m allows for stop-then-retry-upload.
const GET_TTL_SEC  = 30 * 60   // Deepgram fetches shortly after; 30m covers retry + their own fetch window.

let s3Cache = null
function s3() {
  if (!s3Cache) s3Cache = new S3Client({ region: REGION })
  return s3Cache
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end()
  if (!BUCKET) {
    console.error('[scribe-upload-url] SCRIBE_AUDIO_BUCKET not configured')
    return res.status(500).json({ error: 'Scribe audio bucket not configured' })
  }

  const { consultationId, contentType } = req.body || {}
  if (!consultationId || typeof consultationId !== 'string') {
    return res.status(400).json({ error: 'consultationId required' })
  }
  // Defend against path traversal via a weird consult id (shouldn't happen
  // because they're UUIDs server-side, but presign URLs are visible to the
  // provider so better to be explicit).
  if (!/^[a-zA-Z0-9_-]+$/.test(consultationId)) {
    return res.status(400).json({ error: 'invalid consultationId' })
  }

  // Ownership scope: the router enforces AUTH_REQUIRED_ROUTES + the
  // AI_TIGHT_RATE_ROUTES per-IP rate limit, but does NOT verify that the
  // caller is scoped to the requested consultationId. Without this check,
  // provider A can mint presigned S3 URLs for consultation B (different
  // provider / different patient) and write attacker-controlled audio that
  // the transcription pipeline ingests as real consult transcript.
  // Pen-test 2027-01-01 ING-01 follow-through.
  //
  // Admin + supervisor have fleet-wide access (they already see all consults
  // in the admin surfaces); regular providers must own the consult via
  // assigned_provider_id OR provider_id OR created_by. Patient-token path
  // not supported here — scribe is provider-side only.
  const actor = req.auth?.provider
  if (!actor?.id) return res.status(401).json({ error: 'Provider session required' })
  if (!actor.is_admin && !actor.is_supervisor) {
    const supabase = createClient(
      process.env.VITE_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { autoRefreshToken: false, persistSession: false } },
    )
    const { data: consult } = await supabase
      .from('consultations')
      .select('id, assigned_provider_id, provider_id, created_by')
      .eq('id', consultationId)
      .maybeSingle()
    if (!consult) return res.status(404).json({ error: 'Consultation not found' })
    const ownsConsult = [consult.assigned_provider_id, consult.provider_id, consult.created_by]
      .some(id => id && String(id) === String(actor.id))
    if (!ownsConsult) {
      return res.status(403).json({ error: 'Not authorised for this consultation' })
    }
  }

  // Only accept MIME types MediaRecorder actually emits. Rejects anything that
  // might convince S3 to serve content with a browser-executable Content-Type
  // if the bucket is ever misconfigured to be public.
  const safeType = typeof contentType === 'string' && /^(audio|video)\/(webm|mp4|ogg|mpeg)(;.*)?$/i.test(contentType)
    ? contentType
    : 'audio/webm'
  const ext = (safeType.split('/')[1] || 'webm').split(';')[0]
  const key = `scribe/${consultationId}/${Date.now()}.${ext}`

  try {
    const [uploadUrl, downloadUrl] = await Promise.all([
      getSignedUrl(
        s3(),
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: key,
          ContentType: safeType,
          // Server-side encryption applied by the bucket default (SSE-S3 or
          // SSE-KMS). Not setting it here so the bucket policy stays the
          // single source of truth for encryption posture.
        }),
        { expiresIn: PUT_TTL_SEC },
      ),
      getSignedUrl(
        s3(),
        new GetObjectCommand({ Bucket: BUCKET, Key: key }),
        { expiresIn: GET_TTL_SEC },
      ),
    ])
    res.status(200).json({ uploadUrl, downloadUrl, key })
  } catch (e) {
    console.error('[scribe-upload-url]', e.message)
    res.status(500).json({ error: 'presign failed' })
  }
}
