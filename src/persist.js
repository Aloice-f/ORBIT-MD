import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { config } from './config.js'
import { decodeSession, backupSecrets, backupUrlOf } from './session.js'
import * as store from './store.js'

// Optional: back up login keys + settings to YOUR Supabase project (plain REST, no SDK).
const BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, '')
const KEY = process.env.SUPABASE_SERVICE_KEY || ''
// Two ways to back up:
//  direct - SUPABASE_URL + SUPABASE_SERVICE_KEY (the owner's own bot; keys stay on the server that has them)
//  remote - BACKUP_URL only (everyone else): talks to the owner's pairing site, which holds the Supabase keys.
//           Data is encrypted here first, so the pairing site and Supabase only ever see ciphertext.
let REMOTE = '' // set in restore(): BACKUP_URL, else the address the pairing site put inside the SESSION_ID
const direct = Boolean(BASE && KEY)
export let enabled = direct
let secrets = null
const seal = (text) => {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', secrets.encKey, iv)
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')
}
const unseal = (b64) => {
  const b = Buffer.from(b64, 'base64')
  const d = crypto.createDecipheriv('aes-256-gcm', secrets.encKey, b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
}
const remoteUrl = (key) => `${REMOTE}/api/kv/${encodeURIComponent(botId)}/${key}`
const remoteHeaders = () => ({ Authorization: `Bearer ${secrets.token}`, 'Content-Type': 'application/json' })
const headers = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }
const table = `${BASE}/rest/v1/orbit_kv`
let botId = null
let sidNow = '' // fingerprint of the SESSION_ID this bot started with
const timers = {}
const fingerprint = (raw) => crypto.createHash('sha256').update(String(raw || '')).digest('hex').slice(0, 16)

const rowUrl = (key) => `${table}?id=eq.${encodeURIComponent(botId)}&key=eq.${key}`

async function read(key) {
  if (!direct) {
    const r = await fetch(remoteUrl(key), { headers: remoteHeaders() })
    if (r.status === 404) return null
    if (!r.ok) throw new Error(`Backup service read failed (${r.status})`)
    const { value } = await r.json()
    return value ? unseal(value) : null
  }
  const r = await fetch(`${rowUrl(key)}&select=value`, { headers })
  if (!r.ok) throw new Error(`Supabase read failed (${r.status})`)
  return (await r.json())[0]?.value ?? null
}

async function write(key, value) {
  if (!direct) {
    const r = await fetch(remoteUrl(key), { method: 'PUT', headers: remoteHeaders(), body: JSON.stringify({ value: seal(value) }) })
    if (!r.ok) throw new Error(`Backup service write failed (${r.status}${r.status === 403 ? ': this number is not registered; pair again on the pairing site' : ''})`)
    return
  }
  const r = await fetch(`${table}?on_conflict=id,key`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ id: botId, key, value, updated_at: new Date().toISOString() })
  })
  if (!r.ok) throw new Error(`Supabase write failed (${r.status})`)
}

export function packAuth(dir = config.authDir) {
  const files = {}
  for (const f of fs.readdirSync(dir)) files[f] = fs.readFileSync(path.join(dir, f), 'utf8')
  if (sidNow) files.__sid = sidNow
  return zlib.gzipSync(JSON.stringify(files)).toString('base64')
}

export function unpackAuth(b64, dir = config.authDir) {
  const files = JSON.parse(zlib.gunzipSync(Buffer.from(b64, 'base64')).toString())
  fs.mkdirSync(dir, { recursive: true })
  for (const [f, text] of Object.entries(files)) if (f !== '__sid') fs.writeFileSync(path.join(dir, path.basename(f)), text)
}

/** False when the backup was made for a different (older) SESSION_ID, e.g. after pairing again. Old backups without a fingerprint are accepted. */
function backupIsFor(b64) {
  try {
    const sid = JSON.parse(zlib.gunzipSync(Buffer.from(b64, 'base64')).toString()).__sid
    return !sid || !sidNow || sid === sidNow
  } catch { return false }
}

/** Call before the bot connects. Newer keys from Supabase win over the pasted SESSION_ID. */
export async function restore(id, raw) {
  botId = id
  sidNow = fingerprint(raw)
  if (!direct) {
    const env = (process.env.BACKUP_URL || '').trim()
    REMOTE = env.toLowerCase() === 'off' ? '' : env.replace(/\/$/, '') || backupUrlOf(raw)
    enabled = Boolean(REMOTE)
    if (enabled) console.log('Login backup: on (via the pairing site, encrypted)')
  }
  if (!enabled) return
  if (!direct) {
    try { secrets = backupSecrets(decodeSession(raw)) } catch (e) { console.error('Backup disabled:', e.message); botId = null; return }
  }
  try {
    if (!fs.existsSync(path.join(config.authDir, 'creds.json'))) {
      const auth = await read('auth')
      if (auth && backupIsFor(auth)) { unpackAuth(auth); console.log('Restored login from Supabase') }
      else if (auth) console.log('SESSION_ID is newer than the saved backup (you paired again), so the pasted ID is used and the old backup will be replaced.')
    }
    const s = await read('settings')
    if (s) store.replace(JSON.parse(s))
  } catch (e) {
    console.error('Supabase restore skipped:', e.message)
  }
}

const later = (name, ms, fn) => {
  clearTimeout(timers[name])
  timers[name] = setTimeout(() => fn().catch((e) => console.error('Backup failed:', e.message)), ms)
}
const saveAuth = async () => { if (fs.existsSync(config.authDir)) await write('auth', packAuth()) }
const saveSettings = () => write('settings', JSON.stringify(store.all()))

export function start() {
  if (enabled && botId) {
    store.onSave(() => later('settings', 3_000, saveSettings))
    setInterval(() => saveAuth().catch((e) => console.error('Backup failed:', e.message)), 300_000).unref()
  }
}
export function backupAuthSoon() {
  if (enabled && botId) later('auth', 20_000, saveAuth)
}
/** Write everything now (used on shutdown). */
export async function flush() {
  if (!enabled || !botId) return
  Object.values(timers).forEach(clearTimeout)
  try { await Promise.all([saveAuth(), saveSettings()]) } catch (e) { console.error('Final backup failed:', e.message) }
}
/** Forget the backed-up login (after a logout) so a stale copy is not restored. */
export async function wipe() {
  if (!enabled || !botId) return
  if (!direct) return fetch(remoteUrl('auth'), { method: 'DELETE', headers: remoteHeaders() }).catch(() => {})
  await fetch(rowUrl('auth'), { method: 'DELETE', headers }).catch(() => {})
}
