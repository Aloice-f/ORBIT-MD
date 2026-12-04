import http from 'node:http'
import fs from 'node:fs'
import pino from 'pino'
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys'
import { config, prefix, botName, state as botState } from './config.js'
import { listSessions, restoreSession } from './session.js'
import * as store from './store.js'
import * as persist from './persist.js'
import { handle } from './handler.js'
import { guard, onParticipants } from './protection.js'
import { onStatus } from './status.js'
import { remember, onRevoke } from './antidelete.js'
import { textOf, putMeta, peekMeta } from './utils.js'
import { getWaVersion, markStale } from './waversion.js'

const logger = pino({ level: process.env.LOG_LEVEL || 'error' })
const log = (what) => (e) => console.error(`${what} error:`, e?.message ?? e)

// 1. Find every session (one per WhatsApp number). With one session nothing changes from before;
//    with several, each gets its own folder and its own connection inside this one bot.
store.load()
const sessions = listSessions()
if (!sessions.length) {
  console.error('No valid session found. Set SESSION_ID (or SESSION_IDS) or paste your IDs into session/session.txt.')
  if (config.pairSite) console.error(`Get one at ${config.pairSite}`)
  process.exit(1)
}
const multi = sessions.length > 1
for (const s of sessions) s.dir = multi ? `${config.authDir}_${s.number}` : config.authDir

if (!multi) {
  // Supabase backup (optional) is only used for a single number.
  await persist.restore(sessions[0].number, sessions[0].raw)
  persist.start()
} else {
  console.log(`Running ${sessions.length} numbers in one bot: ${sessions.map((s) => s.number).join(', ')}`)
  console.log('Note: every number uses memory (roughly 80-120 MB each). If the server restarts on its own, use a plan with more RAM or split the numbers across servers.')
}
for (const s of sessions) {
  const hadLocal = fs.existsSync(`${s.dir}/creds.json`)
  console.log(`[${s.number}] ${hadLocal ? 'Using saved login keys from ' + s.dir : 'Starting from the pasted SESSION_ID.'}`)
  if (!restoreSession(s.raw, s.dir)) { console.error(`Could not load the session for ${s.number}.`); process.exit(1) }
}
console.log(`Sessions ready. Prefix "${prefix()}", mode "${botState.mode}". Connecting...`)

// Some hosts (Render, Koyeb...) need something listening on $PORT. Panels simply ignore it.
if (process.env.PORT) http.createServer((_, res) => res.end('ok')).listen(config.port)

// Free web hosts (Render) put an app to sleep after ~15 minutes without visitors, and a sleeping bot cannot answer WhatsApp.
// Visiting our own public address now and then counts as a visit. Set KEEP_ALIVE=off to turn this off.
const selfUrl = (process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '')
if (process.env.PORT && selfUrl && (process.env.KEEP_ALIVE || 'on').toLowerCase() !== 'off') {
  setInterval(() => fetch(selfUrl, { signal: AbortSignal.timeout(15_000) }).catch(() => {}), 600_000).unref()
  console.log(`Keep-alive: visiting ${selfUrl} every 10 minutes so the host does not put the bot to sleep.`)
}

// Hosts send SIGTERM before restarting: save keys and settings first.
const socks = new Map() // number -> current socket
const shutdown = async () => {
  for (const s of socks.values()) { try { s.ev.removeAllListeners(); s.end(undefined) } catch {} }
  await persist.flush().catch(() => {})
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('unhandledRejection', log('Unhandled rejection'))
// A stray error inside a library callback must not kill the bot after days of uptime.
process.on('uncaughtException', log('Uncaught exception'))

const active = new Set(sessions.map((s) => s.number))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let waVersion
const retryCounter = new Map() // WhatsApp message retry counts (stops endless decrypt-retry loops)
const retryCache = { get: (k) => retryCounter.get(k), set: (k, v) => { retryCounter.set(k, v); if (retryCounter.size > 5000) retryCounter.delete(retryCounter.keys().next().value) }, del: (k) => retryCounter.delete(k), flushAll: () => retryCounter.clear() }
const lastOpen = new Map() // number -> time of last successful connection
const attempts = new Map() // number -> consecutive failed reconnects

async function connect(session) {
  const { number, dir } = session
  const tag = multi ? `[${number}] ` : ''
  // Never leave an old socket alive: a leftover one keeps receiving messages and every command runs twice.
  const old = socks.get(number)
  if (old) { try { old.ev.removeAllListeners(); old.end(undefined) } catch {} }
  const { state, saveCreds } = await useMultiFileAuthState(dir)
  waVersion = await getWaVersion()
  const sock = makeWASocket({
    version: waVersion,
    logger,
    browser: ['Orbit-MD', 'safari', '3.3'], // same style as BWM-MD (only the label shown under Linked devices)
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    // Speed: skip downloading old chat history at login, and answer group lookups from our own cache.
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    cachedGroupMetadata: async (jid) => peekMeta(jid),
    // Needed so WhatsApp's "please resend" requests for messages that failed to decrypt can be answered.
    getMessage: async () => undefined,
    msgRetryCounterCache: retryCache,
    keepAliveIntervalMs: 25_000,
    retryRequestDelayMs: 500,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
  })

  socks.set(number, sock)
  sock.ev.on('creds.update', async () => { await saveCreds(); if (!multi) persist.backupAuthSoon() })
  sock.ev.on('call', async (calls) => {
    if (!store.get('anticall')) return
    for (const c of calls) {
      if (c.status !== 'offer') continue
      await sock.rejectCall(c.id, c.from).catch(() => {})
      await sock.sendMessage(c.from, { text: 'Calls are not accepted here. Please send a message instead.' }).catch(() => {})
    }
  })
  sock.ev.on('group-participants.update', (e) => onParticipants(sock, e).catch(log('Welcome')))
  sock.ev.on('groups.upsert', (gs) => gs.forEach((g) => putMeta(g.id, g)))
  sock.ev.on('groups.update', (us) => us.forEach((u) => { const cur = peekMeta(u.id); if (cur) putMeta(u.id, { ...cur, ...u }) }))

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    // Only real new messages. ('append' also carries the bot's own outgoing messages and history, which must never run commands.)
    if (type !== 'notify') return
    for (const m of messages) {
      if (!m.message || textOf(m).startsWith(prefix())) console.log(`${tag}Incoming ${m.key.id?.slice(0, 8)} (${type}) ${m.key.fromMe ? 'from me' : 'from ' + String(m.key.participant || m.key.remoteJid).split('@')[0]} in ${m.key.remoteJid.endsWith('@g.us') ? 'group' : m.key.remoteJid === 'status@broadcast' ? 'status' : 'chat'}${m.message ? '' : ' [no content - could not decrypt]'}`)
      if (m.key.remoteJid === 'status@broadcast') { onStatus(sock, m).catch(log('Status')); continue }
      if (!m.key.fromMe) {
        if (store.get('autoread')) sock.readMessages([m.key]).catch(() => {})
        if (store.get('autotyping')) sock.sendPresenceUpdate('composing', m.key.remoteJid).catch(() => {})
      }
      if (store.get('antidelete')) {
        remember(m)
        if (m.message?.protocolMessage) { onRevoke(sock, m).catch(log('Antidelete')); continue }
      }
      guard(sock, m).then((removed) => removed || handle(sock, m)).catch(log('Handler'))
    }
  })

  let announced = false
  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      attempts.set(number, 0)
      lastOpen.set(number, Date.now())
      console.log(`${tag}${botName()} connected as ${sock.user.id.split(':')[0]}`)
      sock.groupFetchAllParticipating().then((all) => Object.values(all).forEach((g) => putMeta(g.id, g))).catch(() => {}) // fill the group cache in the background
      if (!announced) {
        announced = true
        // ANNOUNCE=off stops the "is online" message to yourself on every restart.
        if ((process.env.ANNOUNCE || 'on').toLowerCase() !== 'off') {
          sock
            .sendMessage(jidNormalizedUser(sock.user.id), { text: `✅ ${botName()} is online.\nSend ${prefix()}menu to see commands.` })
            .catch(() => {})
        }
      }
    }
    if (connection !== 'close') return

    const code = lastDisconnect?.error?.output?.statusCode
    const stop = (why) => {
      active.delete(number)
      console.error(`${tag}${why}`)
      if (!active.size) process.exit(1)
    }
    if (code === DisconnectReason.loggedOut) {
      fs.rmSync(dir, { recursive: true, force: true })
      if (!multi) return persist.wipe().finally(() => stop('This session was logged out from the phone. Pair again to get a new SESSION_ID.'))
      return stop('This session was logged out from the phone. Pair again and replace its ID.')
    }
    if (code === DisconnectReason.connectionReplaced) return stop('The same session is connected somewhere else. Run it in one place only.')
    if (code === 405) markStale() // WhatsApp thinks our version is too old: read a fresh one on the next try
    if (sock !== socks.get(number)) return // an old socket closing must not start a second connection
    reconnect(session, code)
  })
}

// Reconnect with growing delays, and keep trying even if a single attempt throws.
// (Before: one failed attempt ended the retries for good, so the bot looked alive but never answered again.)
function reconnect(session, code) {
  const { number } = session
  const tag = multi ? `[${number}] ` : ''
  const n = (attempts.get(number) ?? 0) + 1
  attempts.set(number, n)
  let delay = Math.min(3000 * 2 ** Math.min(n - 1, 5), 60_000)
  // Repeated 405s are not fixed by trying faster; hammering WhatsApp only gets this server rate limited.
  if (code === 405 && n >= 3) delay = 300_000
  console.log(`${tag}Connection closed (${code ?? 'unknown'}), reconnecting in ${Math.round(delay / 1000)}s (attempt ${n})...`)
  setTimeout(() => {
    connect(session).catch((e) => { console.error(`${tag}Reconnect error:`, e?.message ?? e); reconnect(session, 'error') })
  }, delay)
}

// Watchdog: if a number has been offline for 10 minutes, exit so the host starts a clean process.
setInterval(() => {
  for (const s of sessions) {
    if (!active.has(s.number)) continue
    const sock = socks.get(s.number)
    const open = sock?.ws?.isOpen
    if (open) lastOpen.set(s.number, Date.now())
    else if (Date.now() - (lastOpen.get(s.number) ?? Date.now()) > 600_000) {
      console.error(`[${s.number}] Offline for 10 minutes. Exiting so the host restarts the bot.`)
      process.exit(1)
    }
  }
}, 60_000).unref()

for (const s of sessions) {
  await connect(s).catch((e) => {
    console.error(`${multi ? `[${s.number}] ` : ''}Fatal start error:`, e)
    active.delete(s.number)
    if (!active.size) process.exit(1)
  })
  if (multi) await sleep(3000) // start one at a time so the server is not hit by four logins at once
}
