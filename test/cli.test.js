import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import { destination, sortedPath, terminalCode } from '../src/cli.js'
import { openStore, uidOf } from '../src/store.js'

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afterimage-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('both entry points support help without starting the app or creating a session', t => {
  const dir = temporary(t)
  for (const args of [['viewalways.js', '--help'], ['start.js', '--cli', '--help']]) {
    const result = spawnSync(process.execPath, args, {
      encoding: 'utf8', env: { ...process.env, AFTERIMAGE_DIR: dir }, timeout: 10000
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /viewalways/)
  }
  assert.deepEqual(readdirSync(dir), [])
})

test('terminal QR pairs rows and preserves a quiet zone, including an odd final row', () => {
  const lines = stripVTControlCharacters(terminalCode({ size: 3, rows: ['101', '011', '111'] })).split('\n')
  assert.equal(lines.length, 6)
  assert.equal(lines[2], '    ▀▄█    ')
  assert.equal(lines[3], '    ▀▀▀    ')
  for (const n of [0, 1, 4, 5]) assert.equal(lines[n], ' '.repeat(11))
})

test('the CLI remembers the destination and separates chats even with unsafe, identical names', async t => {
  const dir = temporary(t)
  const profile = join(dir, 'profile')
  const root = join(dir, 'Private Media')
  let store = openStore(profile)
  try {
    await assert.rejects(destination(store, undefined, {}), /terminal/)
    await destination(store, root)
    store.close()
    store = openStore(profile)
    assert.equal(await destination(store, undefined, {}), root)
    for (const chat of ['one', 'two']) {
      store.setName(chat, '../A:B', 1)
      const row = { chat, uid: uidOf(chat), at: 0, kind: 'photo', mime: 'image/jpeg' }
      const folder = join(root, '___A_B - ' + uidOf(chat))
      const path = sortedPath(root, store, row, uidOf(chat))
      assert.equal(path, join(folder, 'Photos', '1970-01-01T00-00-00Z-' + row.uid + '.jpg'))
      writeFileSync(path, 'synthetic')
      store.setName(chat, 'Renamed', 2)
      for (const [kind, mime, category, ext] of [
        ['video', 'video/mp4', 'Videos', 'mp4'], ['voice', 'audio/ogg', 'Voice notes', 'ogg']
      ]) {
        const file = sortedPath(root, store, { ...row, kind, mime }, uidOf(chat))
        assert.equal(file, join(folder, category, '1970-01-01T00-00-00Z-' + row.uid + '.' + ext))
      }
    }
    assert.equal(readdirSync(root).length, 2)
  } finally { store.close() }
})
