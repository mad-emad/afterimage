import { accessSync, constants, lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

const help = [
  'Afterimage without a browser or HTTP server',
  'Usage: viewalways [--dir <folder>] [--business]',
  '       wa-afterimage --cli [--dir <folder>] [--business]',
  'The first run asks where to save media. --dir changes that location for new files.',
  'Use WhatsApp > Linked devices to scan the code. Stop with Ctrl+C.'
].join('\n')

// Two modules per character, with a four-module quiet zone on every side.
export function terminalCode({ size, rows }) {
  const lines = []
  for (let y = -4; y < size + 4; y += 2) {
    let line = ''
    for (let x = -4; x < size + 4; x++) {
      const top = rows[y]?.[x] === '1', bottom = rows[y + 1]?.[x] === '1'
      line += top ? (bottom ? '█' : '▀') : (bottom ? '▄' : ' ')
    }
    lines.push('\x1b[30;107m' + line + '\x1b[0m')
  }
  return lines.join('\n')
}

const types = { photo: 'Photos', video: 'Videos', voice: 'Voice notes' }
const extensions = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/amr': 'amr'
}

export function sortedPath(root, store, row, chatId) {
  const key = 'folder:' + chatId
  let chat = store.setting(key)
  if (!chat) {
    const name = (store.name(row.chat) || 'Chat').replace(/[^\p{L}\p{N} _-]/gu, '_').trim().slice(0, 48)
    chat = name + ' - ' + chatId
    store.set(key, chat)
  }
  let dir = root
  for (const part of [chat, types[row.kind]]) {
    dir = join(dir, part)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected a private media directory')
  }
  const date = new Date(row.at).toISOString().slice(0, 19).replaceAll(':', '-')
  return join(dir, date + 'Z-' + row.uid + '.' + (extensions[row.mime] || 'bin'))
}

export async function destination(store, requested, input = process.stdin, output = process.stdout) {
  let folder = requested ?? store.setting('destination')
  if (!folder) {
    if (!input.isTTY || !output.isTTY) throw new Error('Run viewalways in a terminal first, or supply --dir <folder>.')
    const prompt = createInterface({ input, output })
    try {
      folder = (await prompt.question('Private media folder: ')).trim()
    } finally { prompt.close() }
  }
  if (!folder.trim()) throw new Error('Choose a private folder for your media.')
  const path = resolve(folder)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  accessSync(path, constants.W_OK)
  store.set('destination', path)
  return path
}

export async function run(args) {
  const { values } = parseArgs({ args, options: {
    cli: { type: 'boolean' }, dir: { type: 'string' },
    business: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } })
  if (values.help) return console.log(help)
  if (!values.cli) throw new Error(help)
  const { DatabaseSync } = await import('node:sqlite')
  const { openStore, uidOf } = await import('./store.js')
  const { createLog } = await import('./log.js')
  const { createWhatsApp } = await import('./whatsapp.js')
  const dir = resolve(process.env.AFTERIMAGE_DIR || join(homedir(), '.afterimage'), 'cli')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // SQLite releases this lock even if the process is killed.
  const lock = new DatabaseSync(join(dir, 'lock.db'))
  try { lock.exec('BEGIN EXCLUSIVE') } catch {
    lock.close()
    throw new Error('Another CLI process may be using this profile.')
  }
  let store, client, stopping = false
  async function stop(code) {
    if (stopping) return
    stopping = true
    try { await client?.stop() } finally {
      store?.close()
      lock.close()
      process.exit(code)
    }
  }
  try {
    store = openStore(dir)
    const root = await destination(store, values.dir)
    store.set('copies', 'off')
    store.mediaPath = uid => {
      const row = store.get(uid)
      return sortedPath(root, store, row, uidOf(row.chat))
    }
    console.log('Saving locally in ' + root + '. Stop with Ctrl+C.')
    console.log('Unofficial client. WhatsApp may restrict accounts. Only keep media with permission.')
    const log = createLog(store, () => {})
    const interactive = Boolean(process.stdout.isTTY)
    client = createWhatsApp({
      store, log, profilePictures: false, isWatched: () => false, onChange() {}, onMessage() {},
      onState({ phase, qr }) {
        if (phase === 'stopped' || phase === 'expired') return void stop(1)
        if (phase !== 'qr') return
        if (!interactive) {
          console.error('Link this profile in an interactive terminal first.')
          return void stop(1)
        }
        console.log('WhatsApp > Linked devices > Link a device')
        if (process.stdout.columns < qr.size + 8) console.log('Widen the terminal to scan the code.')
        console.log(terminalCode(qr))
      }
    })
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => stop(0))
    await client.start()
    if (values.business && !client.state().linked) await client.choose(true)
  } catch (error) {
    console.error(error.message)
    await stop(1)
  }
}
