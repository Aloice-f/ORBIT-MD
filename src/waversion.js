import fs from 'node:fs'
import path from 'node:path'

// WhatsApp rejects connections (status 405) from clients that announce an out-of-date WhatsApp Web version.
// The number changes every few minutes, and Baileys' built-in number and its "latest" list lag behind, so the
// only reliable source is WhatsApp itself. Some hosts (Render, Railway...) get rate limited (429) when they ask,
// so: ask rarely, remember the last good number on disk, and let the owner set WA_VERSION by hand.
const FILE = path.join(process.env.DATA_DIR || 'data', 'wa-version.json')
const TTL = 6 * 3600_000
const valid = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n > 0)

let cached = null // last number we trust
let at = 0 // when we got it
let nextLive = 0 // do not ask WhatsApp again before this time
let hinted = false
try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (valid(j.version)) cached = j.version } catch {}
const save = (v) => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify({ version: v, savedAt: new Date().toISOString() })) } catch {} }

async function fromWhatsApp() {
  const r = await fetch('https://web.whatsapp.com/sw.js', {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Sec-Fetch-Dest': 'script', 'Sec-Fetch-Mode': 'same-origin' },
    signal: AbortSignal.timeout(10_000)
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const m = (await r.text()).match(/"client_revision":(\d+)/)
  if (!m) throw new Error('client_revision not found')
  return [2, 3000, Number(m[1])]
}

const HINT =
  'To fix this by hand: open https://web.whatsapp.com/sw.js in your own browser, search the page for "client_revision" and copy the number after it. ' +
  'Then set the variable WA_VERSION=2,3000,<that number> on this host and restart.'

/** The WhatsApp Web version to announce, or undefined to let Baileys use its own. */
export async function getWaVersion() {
  const env = (process.env.WA_VERSION || '').split(/[,.\s]+/).filter(Boolean).map(Number)
  if (valid(env)) return env
  if (cached && Date.now() - at < TTL) return cached

  // 1. Ask WhatsApp directly (at most every 5 minutes, every 30 after a 429).
  if (Date.now() >= nextLive) {
    try {
      const v = await fromWhatsApp()
      cached = v; at = Date.now(); hinted = false; save(v)
      console.log(`WhatsApp version ${v.join('.')} (live from WhatsApp)`)
      return v
    } catch (e) {
      const limited = /429/.test(String(e?.message))
      nextLive = Date.now() + (limited ? 30 : 5) * 60_000
      console.error(`Live WhatsApp version lookup failed (${e?.message}). Not asking again for ${limited ? 30 : 5} minutes.`)
    }
  }

  // 2. The last number that worked (kept on disk across restarts).
  if (cached) { console.log(`WhatsApp version ${cached.join('.')} (last saved)`); return cached }

  // 3. Baileys' own list. It can be stale and WhatsApp may answer 405 to it.
  const lib = await import('@whiskeysockets/baileys').catch(() => ({}))
  try {
    const r = await lib.fetchLatestBaileysVersion?.()
    if (valid(r?.version)) {
      console.error(`Using Baileys' own version list (${r.version.join('.')}), which can be out of date.`)
      if (!hinted) { hinted = true; console.error(HINT) }
      return r.version
    }
  } catch (e) { console.error(`Baileys version list failed: ${e?.message ?? e}`) }
  if (!hinted) { hinted = true; console.error(HINT) }
  return undefined
}

/** Call when WhatsApp answers 405: let the next attempt read a fresh number (still rate limited by the rules above). */
export const markStale = () => { at = 0 }
