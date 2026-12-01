// WhatsApp rejects connections (status 405) from clients that announce an old WhatsApp Web version.
// Baileys' built-in number and its "latest" list can lag behind, so we read the live number straight from
// WhatsApp, with fallbacks. Set WA_VERSION=2,3000,1035194821 to force a number by hand.
let cached = null
let at = 0
const TTL = 6 * 3600_000

const valid = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n > 0)

async function fromWhatsApp() {
  const r = await fetch('https://web.whatsapp.com/sw.js', {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Sec-Fetch-Dest': 'script', 'Sec-Fetch-Mode': 'same-origin' },
    signal: AbortSignal.timeout(10_000)
  })
  if (!r.ok) throw new Error(`sw.js ${r.status}`)
  const m = (await r.text()).match(/"client_revision":(\d+)/)
  if (!m) throw new Error('client_revision not found')
  return [2, 3000, Number(m[1])]
}

/** The WhatsApp Web version to announce, or undefined to let Baileys use its own. */
export async function getWaVersion() {
  const env = (process.env.WA_VERSION || '').split(/[,.\s]+/).filter(Boolean).map(Number)
  if (valid(env)) return env
  if (cached && Date.now() - at < TTL) return cached

  const lib = await import('@whiskeysockets/baileys').catch(() => ({}))
  const tries = [
    ['WhatsApp live', fromWhatsApp],
    ['Baileys fetchLatestWaWebVersion', async () => { const r = await lib.fetchLatestWaWebVersion?.(); if (!r || r.isLatest === false) throw new Error(r?.error?.message || 'unavailable'); return r.version }],
    ['Baileys fetchLatestBaileysVersion', async () => { const r = await lib.fetchLatestBaileysVersion?.(); if (!r || r.isLatest === false) throw new Error(r?.error?.message || 'unavailable'); return r.version }]
  ]
  for (const [name, fn] of tries) {
    try {
      const v = await fn()
      if (valid(v)) { cached = v; at = Date.now(); console.log(`WhatsApp version ${v.join('.')} (from ${name})`); return v }
    } catch (e) {
      console.error(`Could not get the WhatsApp version from ${name}: ${e?.message ?? e}`)
    }
  }
  console.error('No WhatsApp version found online; using the one built into Baileys. If you see status 405, set WA_VERSION.')
  return cached ?? undefined
}

/** Call when WhatsApp answers 405: forget the cached number so the next attempt reads a fresh one. */
export const markStale = () => { at = 0 }
