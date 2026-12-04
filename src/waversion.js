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

// BWM-MD's way: ask Baileys for its published version (a small file on GitHub, so hosts are not rate limited
// the way they are by web.whatsapp.com). isLatest is false when the lookup failed and Baileys fell back to its
// built-in number, in which case we do not trust it here and try the other sources first.
async function fromBaileys() {
  const lib = await import('@whiskeysockets/baileys')
  const r = await lib.fetchLatestBaileysVersion()
  if (!valid(r?.version)) throw new Error('no version returned')
  if (!r.isLatest) throw new Error(r.error?.message || 'Baileys could not reach its version list')
  return r.version
}

const HINT =
  'To fix this by hand: open https://web.whatsapp.com/sw.js in your own browser, search the page for "client_revision" and copy the number after it. ' +
  'Then set the variable WA_VERSION=2,3000,<that number> on this host and restart.'

let stale = false // set when WhatsApp answered 405 to the number we announced

/** The WhatsApp Web version to announce, or undefined to let Baileys use its own. */
export async function getWaVersion() {
  const env = (process.env.WA_VERSION || '').split(/[,.\s]+/).filter(Boolean).map(Number)
  if (valid(env)) return env
  if (cached && !stale && Date.now() - at < TTL) return cached

  // Normally Baileys' own list first (the way BWM-MD does it; no rate limits on Render and similar hosts), then WhatsApp.
  // After a 405 the Baileys number is the suspect, so WhatsApp is asked first and the order flips.
  const sources = [
    ['Baileys', fromBaileys, null],
    ['live from WhatsApp', fromWhatsApp, 'live']
  ]
  if (stale) sources.reverse()
  for (const [label, fn, kind] of sources) {
    if (kind === 'live' && Date.now() < nextLive) continue // asked recently: do not hammer WhatsApp
    try {
      const v = await fn()
      if (stale && cached && v.join() === cached.join() && label === 'Baileys') continue // same number that just got a 405
      cached = v; at = Date.now(); stale = false; hinted = false; save(v)
      console.log(`WhatsApp version ${v.join('.')} (${label})`)
      return v
    } catch (e) {
      if (kind === 'live') {
        const limited = /429/.test(String(e?.message))
        nextLive = Date.now() + (limited ? 30 : 5) * 60_000
        console.error(`Live WhatsApp version lookup failed (${e?.message}). Not asking again for ${limited ? 30 : 5} minutes.`)
      } else console.error(`Baileys version list unavailable (${e?.message ?? e}).`)
    }
  }

  // The last number that worked (kept on disk across restarts).
  if (cached) { console.log(`WhatsApp version ${cached.join('.')} (last saved)`); return cached }

  // Baileys' built-in number. It can be stale and WhatsApp may answer 405 to it.
  const lib = await import('@whiskeysockets/baileys').catch(() => ({}))
  try {
    const r = await lib.fetchLatestBaileysVersion?.()
    if (valid(r?.version)) {
      console.error(`Using Baileys' built-in version (${r.version.join('.')}), which can be out of date.`)
      if (!hinted) { hinted = true; console.error(HINT) }
      return r.version
    }
  } catch (e) { console.error(`Baileys version list failed: ${e?.message ?? e}`) }
  if (!hinted) { hinted = true; console.error(HINT) }
  return undefined
}

/** Call when WhatsApp answers 405: the next attempt asks WhatsApp first and refuses to reuse the number that just failed. */
export const markStale = () => { stale = true }
