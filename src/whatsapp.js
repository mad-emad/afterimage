// The WhatsApp side: link this computer, stay connected, save every view-once item that arrives, send a copy to your own chat.
import { createWriteStream, rmSync } from 'node:fs'
import { rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as wait } from 'node:timers/promises'
import makeWASocket, {
  Browsers, DisconnectReason, defaultReconnectPolicy, downloadMediaMessage, fetchLatestWaWebVersion,
  isJidGroup, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser, isWABusinessPlatform, jidNormalizedUser,
  makeCacheableSignalKeyStore, proto, toNumber, useSqliteAuthState
} from 'baileys'
import { encode } from 'uqr'
import { describe } from './log.js'
import { findOnce } from './once.js'
import { uidOf } from './store.js'

const MAX_BYTES = 256 * 1024 * 1024
const A_DAY = 24 * 60 * 60 * 1000
const RETRY_AFTER = [2_000, 15_000, 60_000]
const PARALLEL = 3
const PAUSE = 2_000 // between two copies, so that many at once do not leave in one burst
const OPEN_WITHIN = 14 * A_DAY // WhatsApp throws away a view-once message that nobody opened by then
const OUTDATED = 405
const CODE_ROUNDS = 10 // about 25 minutes of QR codes on an open page before it waits for a click

// The sender chooses the declared type, and the page serves the file. Only plain media types get through.
const SAFE_TYPE = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm|3gpp)|audio\/(ogg|mp4|mpeg|aac|amr))$/
const DEFAULT_TYPE = { photo: 'image/jpeg', video: 'video/mp4', voice: 'audio/ogg' }
const typeOf = (kind, declared = '') => {
  const type = declared.split(';')[0].trim().toLowerCase()
  return SAFE_TYPE.test(type) ? type : DEFAULT_TYPE[kind]
}

// WhatsApp Business only links to WhatsApp Business, and Baileys can only introduce itself as the ordinary app.
// This completes its introduction: https://github.com/WhiskeySockets/Baileys/issues/2782
const { ClientPayload } = proto
const introduce = ClientPayload.fromObject
let business = false
ClientPayload.fromObject = payload => introduce(business
  ? {
      ...payload,
      userAgent: { ...payload.userAgent, platform: ClientPayload.UserAgent.Platform.SMB_ANDROID },
      webInfo: { webSubPlatform: ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER }
    }
  : payload)
const codeFor = qr => (business ? qr.replace(/,\d+$/, ',1') : qr) // the last field names the kind of device

/** What is kept of a message once its file is here: how it looks in a chat, without the keys that open it on WhatsApp. */
function lookOf(message) {
  const [[type, { waveform, jpegThumbnail }]] = Object.entries(message)
  return proto.Message.encode({ [type]: { waveform, jpegThumbnail } }).finish()
}

async function* capped(source) {
  let total = 0
  for await (const chunk of source) {
    if ((total += chunk.length) > MAX_BYTES) throw new Error('The file is larger than 256 MB')
    yield chunk
  }
}

export function createWhatsApp({ store, log, onState, onMessage, onChange, isWatched, profilePictures = true }) {
  let sock
  let session
  let state = { phase: 'starting' }
  let stopping = false
  let rounds = 0
  let turn = Promise.resolve()

  const copies = () => store.setting('copies') !== 'off'
  const setState = next => onState(state = { ...next, business, copies: copies(), linked: Boolean(session?.state.creds.me) })
  const me = () => [sock?.user?.id, sock?.user?.lid].filter(Boolean).map(jidNormalizedUser)

  // ---------------------------------------------------------------- connection

  async function start(options = {}) {
    session = await useSqliteAuthState({ dbPath: join(store.dir, 'session.db'), driver: 'node:sqlite' })
    if (session.state.creds.me) business = isWABusinessPlatform(session.state.creds.platform)
    setState(state)
    sock = makeWASocket({
      auth: { creds: session.state.creds, keys: makeCacheableSignalKeyStore(session.state.keys, log.library) },
      // WhatsApp sends view-once media to linked phones and keeps it back from linked browsers.
      browser: Browsers.android('Afterimage'),
      autoConnect: false,
      reconnect: keepTrying,
      markOnlineOnConnect: false, // the phone keeps its own notifications
      syncFullHistory: false,
      logger: log.library,
      ...options
    })
    sock.ev.on('creds.update', session.saveCreds)
    const current = sock // one that is being closed on purpose has nothing more to say
    sock.ev.on('connection.update', update => current === sock && onConnection(update).catch(error => log.error('Connection handling failed', describe(error))))
    sock.ev.on('contacts.upsert', learnNames)
    sock.ev.on('contacts.update', contacts => {
      learnNames(contacts)
      for (const { id, imgUrl } of contacts) if (imgUrl) learnFace(id, true)
    })
    sock.ev.on('groups.upsert', learnGroups)
    sock.ev.on('groups.update', learnGroups)
    sock.ev.on('messages.upsert', ({ messages, type }) => takeAll(messages, type === 'notify' ? 'live' : 'while offline'))
    sock.ev.on('messages.update', updates => {
      takeAll(updates.map(({ key, update }) => ({ ...update, key })), 'update')
      for (const { key, update } of updates) {
        if (key.fromMe && update.status === proto.WebMessageInfo.Status.ERROR) log.error('WhatsApp refused a copy for your own chat', { code: update.messageStubParameters?.[0] })
      }
    })
    sock.ev.on('messaging-history.set', ({ messages, contacts, syncType }) => {
      learnNames(contacts)
      log.debug('History received', { messages: messages.length, syncType })
      takeAll(messages, 'history')
    })
    sock.connect().catch(() => {}) // the reason arrives in connection.update
  }

  async function stop({ forget = false } = {}) {
    const old = sock
    sock = undefined
    await old?.destroy()
    await session?.saveCreds()
    session?.close()
    session = undefined
    if (!forget) return
    store.dropCopies() // the next account has another chat
    for (const end of ['', '-wal', '-shm']) rmSync(join(store.dir, `session.db${end}`), { force: true })
  }

  /** One at a time, so a quick second click cannot open two connections. */
  function restart({ forget, ...options } = {}) {
    return turn = turn.catch(() => {}).then(async () => {
      await stop({ forget })
      if (!stopping) await start(options)
    })
  }

  /** Baileys gives up when it is offline before the first link. Keep trying there too. */
  function keepTrying(context) {
    const delay = defaultReconnectPolicy(context)
    const final = [DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch, DisconnectReason.connectionReplaced, OUTDATED]
    if (delay === false && context.initiatedBy !== 'local' && !final.includes(context.statusCode)) return 5_000
    return context.statusCode === OUTDATED ? false : delay
  }

  async function onConnection({ connection, qr, isNewLogin, lastDisconnect }) {
    if (stopping) return
    if (qr) {
      if (state.phase !== 'qr') log.info('Waiting for the QR code to be scanned')
      const { size, data } = encode(codeFor(qr), { ecc: 'M', border: 0 })
      setState({ phase: 'qr', qr: { size, rows: data.map(row => row.map(Number).join('')) }, note: state.note })
    }
    if (isNewLogin) setState({ phase: 'linking' })
    if (connection === 'open') {
      const [jid] = me()
      setState({ phase: 'online', me: { name: sock.user.name || sock.user.notify, number: `+${jid.split('@')[0]}` } })
      log.info('Connected to WhatsApp')
      for (const row of store.waiting()) enqueue(row.uid)
      sendCopies()
      asked.clear()
      for (const row of store.withheld(Date.now() - OPEN_WITHIN)) askPhone(row.chat)
      onChange()
      for (const chat of store.chats()) learnFace(chat)
    }
    if (connection === 'close') await onClose(describe(lastDisconnect?.error))
  }

  async function onClose({ code, message }) {
    switch (code) {
      case DisconnectReason.restartRequired:
        return setState({ phase: 'linking' })
      case DisconnectReason.loggedOut:
        log.warn('This computer is no longer linked to WhatsApp', { code, message })
        setState({ phase: 'starting', note: 'unlinked' })
        return restart({ forget: true })
      case DisconnectReason.connectionReplaced:
      case DisconnectReason.forbidden:
      case DisconnectReason.multideviceMismatch:
        log.error('WhatsApp closed the connection for good', { code, message })
        return setState({ phase: 'stopped', code })
      case OUTDATED: {
        const { version, isLatest } = await fetchLatestWaWebVersion()
        log.warn('WhatsApp asked for a newer client version', { version: version.join('.'), isLatest })
        if (isLatest && !state.updated) {
          setState({ phase: 'starting', updated: true })
          return restart({ version })
        }
        return setState({ phase: 'stopped', code })
      }
    }
    if (!session?.state.creds.me && code === DisconnectReason.timedOut) {
      log.info('The QR code expired')
      setState({ phase: 'expired' })
      return isWatched() && ++rounds < CODE_ROUNDS ? restart() : undefined
    }
    if (state.phase !== 'offline') log.warn('Connection lost. Reconnecting', { code, message })
    setState({ phase: 'offline', me: state.me, code })
  }

  /** A fresh QR code, or another try after a stop. */
  async function renew() {
    if (!['expired', 'stopped'].includes(state.phase)) return
    rounds = 0
    setState({ phase: 'starting' })
    await restart()
  }

  /** Which app the phone uses: the ordinary one or WhatsApp Business. The phone only accepts a code made for its own. */
  async function choose(next) {
    if (state.linked || next === business) return
    business = next
    rounds = 0
    setState({ phase: 'starting' })
    await restart()
  }

  // --------------------------------------------------------------------- names

  function learnNames(contacts = []) {
    let changed = false
    for (const { id, lid, phoneNumber, name, verifiedName, notify } of contacts) {
      const [label, rank] = name ? [name, 3] : verifiedName ? [verifiedName, 2] : [notify, 1]
      for (const jid of [id, lid, phoneNumber]) if (jid && store.setName(jidNormalizedUser(jid), label, rank)) changed = true
    }
    if (changed) onChange()
  }

  function learnGroups(groups) {
    const changed = groups.filter(({ id, subject }) => store.setName(id, subject, 3))
    if (changed.length) onChange()
  }

  let faces = Promise.resolve()
  /** Saves the profile picture of someone on the page, one at a time and once a day. Who hides theirs keeps their initials. */
  function learnFace(jid, changed) {
    if (!profilePictures) return
    faces = faces.then(async () => {
      let chat = jid
      try {
        if (!isJidGroup(jid)) chat = await personOf(jid)
        if (!store.chats().includes(chat) || (!changed && Date.now() - store.face(uidOf(chat)) < A_DAY)) return
        const url = await sock.profilePictureUrl(chat, 'preview').catch(error => {
          if (![401, 404].includes(error.data)) throw error // these two mean hidden, or none
        })
        const answer = url && await fetch(url, { signal: AbortSignal.timeout(20_000) })
        if (answer && !answer.ok) throw Object.assign(new Error('The picture could not be downloaded'), { code: answer.status })
        if (!answer && !store.face(uidOf(chat))) return
        store.setFace(chat, answer && Buffer.from(await answer.arrayBuffer()))
        onChange()
      } catch (error) {
        if (!stopping) log.debug('No profile picture', describe(error))
      }
    })
  }

  /** One person can appear as a phone number or as an anonymous LID. Prefer the number when it is known. */
  async function personOf(jid, alt) {
    const known = [jid, alt].filter(Boolean).map(jidNormalizedUser)
    const number = known.find(isPnUser)
    if (number) return number
    const lid = known.find(isLidUser)
    const mapped = lid && await sock.signalRepository.lidMapping.getPNForLID(lid).catch(() => null)
    return mapped ? jidNormalizedUser(mapped) : known[0]
  }

  // ------------------------------------------------------------------- capture

  function takeAll(messages, source) {
    for (const message of messages) {
      const items = findOnce(message)
      if (items.length || (!message.message && source !== 'history')) { // history is full of empty group notices
        log.debug('Message of interest', {
          source, viewOnce: message.key.isViewOnce, stub: message.messageStubType, holds: Object.keys(message.message ?? {}).join(' '),
          media: items.map(({ kind, content, quoted }) => `${kind} ${content ? 'with' : 'without'} keys${quoted ? ' in a reply' : ''}`).join(', ')
        })
      }
      for (const item of items) {
        take(message, item, source).catch(error => log.error('A view-once message could not be read', describe(error)))
      }
    }
  }

  async function take(message, item, source) {
    const { remoteJid, remoteJidAlt } = message.key
    if (item.fromMe || isJidStatusBroadcast(remoteJid) || isJidNewsletter(remoteJid)) return
    if (me().includes(jidNormalizedUser(item.sender))) return

    const chat = isJidGroup(remoteJid) ? remoteJid : await personOf(remoteJid, remoteJidAlt)
    const sender = isJidGroup(chat) ? await personOf(item.sender, item.senderAlt) : chat

    // The same item can come live, from history and inside a reply. Its id decides whether there is anything new.
    const uid = uidOf(item.id)
    const known = store.get(uid)
    if (known && known.status !== 'withheld') return

    const media = item.content && Object.values(item.content)[0]
    const at = known?.at ?? ((toNumber(message.messageTimestamp) * 1000) || Date.now())
    if (!media) {
      // The phone deletes the media once it is opened. There is nothing left to save, so there is nothing to show.
      const opened = message.status === proto.WebMessageInfo.Status.PLAYED || at < Date.now() - OPEN_WITHIN
      if (opened && known) { store.forget(uid); onChange() }
      if (opened || known || item.quoted) return
    }
    if (!item.quoted) store.setName(sender, message.pushName, 1)
    store.save(uid, {
      chat,
      sender,
      at,
      status: media ? 'saving' : 'withheld',
      kind: item.kind,
      ...(media && {
        mime: typeOf(item.kind, media.mimetype),
        size: toNumber(media.fileLength) || undefined,
        seconds: media.seconds || undefined,
        width: media.width || undefined,
        height: media.height || undefined,
        caption: media.caption || undefined,
        payload: proto.WebMessageInfo.encode({
          key: { remoteJid, id: item.id, fromMe: false, ...(isJidGroup(remoteJid) && { participant: item.sender }) },
          message: item.content
        }).finish()
      })
    })
    onMessage(uid)

    const detail = { id: uid, kind: item.kind, source: item.quoted ? 'reply' : source }
    if (media) {
      log.info('View-once message received', detail)
      enqueue(uid)
    } else {
      log.info('A view-once message came without its media. Asking the phone', detail)
      askPhone(remoteJid)
    }
    learnFace(chat)
    if (isJidGroup(chat) && !store.name(chat)) sock.groupMetadata(chat).then(group => learnGroups([group]), () => {})
  }

  /** The phone keeps the media until the message is opened. Its copy of the chat arrives as history, once per chat and connection. */
  const asked = new Set()
  function askPhone(jid) {
    if (asked.has(jid)) return
    asked.add(jid)
    const latest = { remoteJid: jid, fromMe: false, id: 'LATEST' } // the phone goes by the time, not by the id
    sock.fetchMessageHistory(50, latest, Date.now()).catch(error => log.warn('The phone could not be asked', describe(error)))
  }

  // ------------------------------------------------------------------ download

  const queue = new Set()
  const active = new Set()

  function enqueue(uid) {
    if (active.has(uid)) return
    queue.add(uid)
    pump()
  }

  function pump() {
    for (const uid of queue) {
      if (active.size >= PARALLEL) return
      queue.delete(uid)
      active.add(uid)
      download(uid).finally(() => {
        active.delete(uid)
        pump()
      })
    }
  }

  async function download(uid) {
    for (let attempt = 0; ; attempt++) {
      const row = store.get(uid)
      if (!row?.payload || stopping) return
      let file
      try {
        file = store.mediaPath(uid)
        const original = proto.WebMessageInfo.decode(row.payload)
        const stream = await downloadMediaMessage(original, 'stream', {}, {
          logger: log.library,
          // Expired media: Baileys asks the phone to upload it again. A phone that is off never answers.
          reuploadRequest: message => Promise.race([
            sock.updateMediaMessage(message),
            wait(45_000).then(() => { throw Object.assign(new Error('The phone did not send the file again'), { code: 410 }) })
          ])
        })
        await pipeline(stream, capped, createWriteStream(`${file}.part`, { mode: 0o600 }), { signal: AbortSignal.timeout(600_000) })
        if (!store.get(uid)?.payload) return rmSync(`${file}.part`, { force: true }) // deleted meanwhile
        await rename(`${file}.part`, file)
        const { size } = await stat(file)
        store.save(uid, { status: 'saved', size, payload: copies() ? lookOf(original.message) : null, reason: null })
        onMessage(uid)
        log.info('Saved', { id: uid, kind: row.kind, bytes: size, attempt: attempt + 1 })
        return void sendCopies()
      } catch (error) {
        if (file) rmSync(`${file}.part`, { force: true })
        if (stopping || !store.get(uid)?.payload) return
        const detail = { id: uid, kind: row.kind, attempt: attempt + 1, ...describe(error) }
        const expired = [403, 404, 410].includes(detail.code)
        if (!expired && attempt < RETRY_AFTER.length) {
          log.warn('Download failed. Trying again', detail)
          await wait(RETRY_AFTER[attempt])
          continue
        }
        store.save(uid, { status: 'failed', reason: expired ? 'expired' : 'network' })
        onMessage(uid)
        return log.error(expired ? 'The media is no longer on WhatsApp' : 'Download failed', detail)
      }
    }
  }

  // -------------------------------------------------------------------- copies

  let copying = false

  /** Sends what was saved to your own chat, one after another, so that you can open it on your phone as well. */
  async function sendCopies() {
    if (copying) return
    copying = true
    for (let row, failed = 0; !stopping && state.phase === 'online' && (row = store.uncopied());) {
      const detail = { id: row.uid, kind: row.kind, attempt: failed + 1 }
      try {
        await sendCopy(row)
        if (stopping) return
        log.info('Sent to your own chat', detail)
      } catch (error) {
        if (stopping) return
        Object.assign(detail, describe(error))
        if (failed < RETRY_AFTER.length) {
          log.warn('It could not be sent to your own chat. Trying again', detail)
          await wait(RETRY_AFTER[failed++])
          continue
        }
        log.error('It could not be sent to your own chat', detail)
      }
      store.save(row.uid, { payload: null })
      failed = 0
      await wait(PAUSE)
    }
    copying = false
  }

  async function sendCopy({ uid, chat, sender, kind, mime, seconds, width, height, caption, payload }) {
    const own = me().find(isPnUser) ?? me()[0]
    const from = [store.name(sender) ?? (isPnUser(sender) ? `+${sender.split('@')[0]}` : 'Unknown number'), isJidGroup(chat) && store.name(chat)].filter(Boolean).join('\n')
    const { waveform, jpegThumbnail } = Object.values(proto.Message.decode(payload))[0]
    const content = {
      [{ photo: 'image', video: 'video', voice: 'audio' }[kind]]: { url: store.mediaPath(uid) },
      // For anything undefined here Baileys would put a readable copy of the file in the temporary folder and look there.
      seconds, width, height, waveform: waveform ?? null, jpegThumbnail: jpegThumbnail ?? null,
      ...(kind === 'voice'
        ? mime === 'audio/ogg' ? { ptt: true } : { mimetype: mime }
        : { mimetype: mime, caption: [from, caption].filter(Boolean).join('\n\n') })
    }
    const sent = await sock.sendMessage(own, content, { mediaUploadTimeoutMs: 600_000 })
    if (kind !== 'voice') return
    // A voice note has no caption. No preview either: the name is whatever its owner made it, also a link.
    await sock.sendMessage(own, { text: from, linkPreview: null }, { quoted: sent })
      .catch(error => log.warn('The name could not be added to a voice note', describe(error)))
  }

  return {
    start,
    renew,
    choose,
    state: () => state,
    /** Sign this computer out of WhatsApp. Saved messages stay. */
    unlink: () => sock.logout(),
    retry(uid) {
      if (store.get(uid)?.status !== 'failed') return
      store.save(uid, { status: 'saving', reason: null })
      onMessage(uid)
      enqueue(uid)
    },
    /** Whether what is saved from now on also goes to your own chat. */
    setCopies(on) {
      store.set('copies', on ? 'on' : 'off')
      if (!on) store.dropCopies()
      setState(state)
    },
    async stop() {
      stopping = true
      await stop()
    }
  }
}
