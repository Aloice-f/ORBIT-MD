import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { config } from './config.js'

export const SESSION_PREFIX = 'ORBIT~'

// Only these files travel inside a session ID: the login (creds), the one-time keys WhatsApp already holds
// (pre-keys) and sync data. Conversation state (session-*, sender-key-*) is deliberately left out: the pairing
// site keeps using it for a moment after the copy is taken, so the copy goes stale and every message then fails
// with "Bad MAC". Without it the bot simply sets up fresh conversations with your phone and contacts.
const KEEP = /^(creds|pre-key-\d+|app-state-sync-key-[\w.=-]+|app-state-sync-version-[\w.=-]+|lid-mapping-[\w.=-]+)\.json$/

/** Every file in an auth folder (creds.json plus the encryption keys WhatsApp already knows about) -> "ORBIT~...". */
export function encodeSessionDir(dir, backup = '') {
  const files = {}
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name)
    if (KEEP.test(name) && fs.statSync(file).isFile()) files[name] = fs.readFileSync(file, 'utf8')
  }
  if (!files['creds.json']) throw new Error('creds.json missing')
  return SESSION_PREFIX + zlib.gzipSync(JSON.stringify({ v: 2, files, ...(backup ? { backup } : {}) })).toString('base64url')
}

/** Old style: just creds.json text -> "ORBIT~...". Kept so older code keeps working. */
export const encodeSession = (credsJson) => SESSION_PREFIX + zlib.gzipSync(credsJson).toString('base64url')

/** Session ID -> { fileName: text }. Understands new IDs (with keys) and old creds-only IDs. */
export function decodeFiles(id) {
  const m = String(id).replace(/\s+/g, '').match(/ORBIT~([A-Za-z0-9_-]+)/)
  if (!m) throw new Error('SESSION_ID must start with ORBIT~')
  const json = zlib.gunzipSync(Buffer.from(m[1], 'base64url')).toString()
  const parsed = JSON.parse(json)
  const files = parsed?.v === 2 && parsed.files ? parsed.files : { 'creds.json': json }
  const creds = JSON.parse(files['creds.json'] ?? 'null')
  if (!creds?.noiseKey || !creds?.signedIdentityKey) throw new Error('Not a WhatsApp session')
  return files
}

/** Session ID -> creds.json text. Throws if it is not a valid session. */
export const decodeSession = (id) => decodeFiles(id)['creds.json']

/** The WhatsApp number inside a session (used to key backups). */
export const sessionNumber = (credsJson) => String(JSON.parse(credsJson).me?.id ?? 'default').split(/[:@]/)[0]

/** The raw SESSION_ID value, from the environment or session.txt ('' if none). Kept for older code. */
export const readRaw = () => readAllRaw()[0] ?? ''

/**
 * Every session ID found in: the SESSION_ID / SESSION_IDS variables, session/*.txt and session.txt.
 * IDs can be on separate lines, separated by spaces or commas, or all pasted together. Duplicates are dropped.
 */
export function readAllRaw() {
  const sources = [process.env.SESSION_ID, process.env.SESSION_IDS]
  const files = ['session.txt']
  try {
    for (const f of fs.readdirSync('session').sort()) if (f.toLowerCase().endsWith('.txt')) files.push(path.join('session', f))
  } catch {}
  for (const f of files) {
    try { if (fs.existsSync(f)) sources.push(fs.readFileSync(f, 'utf8')) } catch {}
  }
  const ids = new Set()
  for (const src of sources) for (const m of String(src ?? '').matchAll(/ORBIT~[A-Za-z0-9_-]+/g)) ids.add(m[0])
  return [...ids]
}

/** Valid sessions as [{ raw, number }] (one per WhatsApp number). Invalid IDs are reported and skipped. */
export function listSessions() {
  const out = []
  const seen = new Set()
  readAllRaw().forEach((raw, i) => {
    try {
      const number = sessionNumber(decodeSession(raw))
      if (seen.has(number)) return console.error(`Session #${i + 1} is the same number (${number}) as an earlier one; skipped.`)
      seen.add(number)
      out.push({ raw, number })
    } catch (e) {
      console.error(`Session #${i + 1} is not valid and was skipped: ${e.message}`)
    }
  })
  return out
}

/**
 * Make sure <dir>/creds.json exists. Local creds (including ones restored from Supabase) win
 * over the pasted session, so newer keys are never reset to the pasted copy. True when a session exists.
 */
export function restoreSession(raw = readRaw(), dir = config.authDir) {
  if (fs.existsSync(path.join(dir, 'creds.json'))) return true
  if (!String(raw).trim()) return false
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(decodeFiles(raw))) {
    if (!KEEP.test(name)) continue // never write outside the auth folder, and drop stale conversation state from older IDs
    fs.writeFileSync(path.join(dir, name), text)
  }
  return true
}

/**
 * Secrets derived from the login itself, so nobody has to configure anything:
 *  token  - proves to the backup service that this bot owns the number (the service only stores its hash)
 *  encKey - encrypts backups before they leave the bot, so the backup service can never read the keys
 */
export function backupSecrets(credsJson) {
  const seed = JSON.parse(credsJson).advSecretKey
  if (!seed) throw new Error('creds has no advSecretKey')
  const d = (label) => crypto.createHmac('sha256', String(seed)).update(label).digest()
  return { token: d('orbit-backup-token').toString('hex'), encKey: d('orbit-backup-enc') }
}

/** The backup service address the pairing site put inside this session ID ('' if none). Only https is accepted. */
export function backupUrlOf(id) {
  try {
    const m = String(id).replace(/\s+/g, '').match(/ORBIT~([A-Za-z0-9_-]+)/)
    const url = JSON.parse(zlib.gunzipSync(Buffer.from(m[1], 'base64url')).toString()).backup
    return /^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(url || '') ? url.replace(/\/$/, '') : ''
  } catch { return '' }
}
