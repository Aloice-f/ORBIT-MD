import crypto from 'node:crypto'
import { decodeSession, backupSecrets, sessionNumber } from './session.js'

// Runs only on YOUR pairing site. It holds the Supabase keys; bots never see them.
// Bots send encrypted blobs; a bot may only touch the row of its own number, proven by a token that
// is derived from its login and registered here when the person pairs.
const BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, '')
const KEY = process.env.SUPABASE_SERVICE_KEY || ''
export const enabled = Boolean(BASE && KEY)
const headers = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }
const table = `${BASE}/rest/v1/orbit_kv`
const row = (id, key) => `${table}?id=eq.${encodeURIComponent(id)}&key=eq.${key}`
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex')
const MAX_BODY = 8 * 1024 * 1024

async function getRow(id, key) {
  const r = await fetch(`${row(id, key)}&select=value`, { headers })
  if (!r.ok) throw new Error(`db read ${r.status}`)
  return (await r.json())[0]?.value ?? null
}
async function putRow(id, key, value) {
  const r = await fetch(`${table}?on_conflict=id,key`, {
    method: 'POST', headers: { ...headers, Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ id, key, value, updated_at: new Date().toISOString() })
  })
  if (!r.ok) throw new Error(`db write ${r.status}`)
}

/** Called when pairing succeeds: remember (as a hash) which token may back up this number. */
export async function register(sessionId) {
  if (!enabled) return
  const creds = decodeSession(sessionId)
  await putRow(sessionNumber(creds), 'token', sha(backupSecrets(creds).token))
}

const hits = new Map()
const tooMany = (ip) => {
  const now = Date.now()
  const r = (hits.get(ip) ?? []).filter((t) => now - t < 600_000)
  r.push(now); hits.set(ip, r)
  return r.length > 300
}

const body = (req) => new Promise((resolve, reject) => {
  let n = 0; const parts = []
  req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { reject(new Error('too large')); req.destroy() } else parts.push(c) })
  req.on('end', () => resolve(Buffer.concat(parts).toString()))
  req.on('error', reject)
})

/** Returns true if the request was for /api/kv and has been answered. */
export async function route(req, res, url, ip) {
  const m = url.match(/^\/api\/kv\/(\d{5,20})\/(auth|settings)$/)
  if (!m) return false
  const out = (code, data = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); return true }
  if (!enabled) return out(503, { error: 'Backup service is not configured' })
  if (tooMany(ip)) return out(429, { error: 'Slow down' })
  const [, id, key] = m
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    const stored = await getRow(id, 'token')
    const ok = stored && token && crypto.timingSafeEqual(Buffer.from(sha(token)), Buffer.from(stored))
    if (!ok) return out(403, { error: 'Not allowed' })
    if (req.method === 'GET') { const v = await getRow(id, key); return v == null ? out(404) : out(200, { value: v }) }
    if (req.method === 'PUT') {
      const { value } = JSON.parse((await body(req)) || '{}')
      if (typeof value !== 'string' || !value) return out(400, { error: 'value required' })
      await putRow(id, key, value); return out(200, { ok: true })
    }
    if (req.method === 'DELETE') { await fetch(row(id, key), { method: 'DELETE', headers }); return out(200, { ok: true }) }
    return out(405)
  } catch (e) {
    console.error('Backup service error:', e.message)
    return out(500, { error: 'Backup service error' })
  }
}
