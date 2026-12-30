import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startServer } from '../src/server.js'

const dir = mkdtempSync(join(tmpdir(), 'afterimage-'))
const calls = []
let server

/** Plain http, because fetch does not let a test choose Host or Sec-Fetch-Site. */
const ask = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(server.url)
  request({ hostname, port, path, method, headers }, async res => {
    let text = ''
    for await (const chunk of res) text += chunk
    resolve({ status: res.statusCode, headers: res.headers, text })
  }).on('error', reject).end(body)
})

before(async () => {
  writeFileSync(join(dir, 'index.html'), 'page')
  writeFileSync(join(dir, 'clip'), '0123456789')
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'page.js'), '')
  server = await startServer({
    port: 48700,
    dir,
    onError: error => calls.push(error.message),
    api: {
      snapshot: () => ({ hello: 1 }),
      media: uid => (uid === 'abc' ? { file: join(dir, 'clip'), type: 'video/mp4' } : undefined),
      face: id => (id === 'abc' ? join(dir, 'clip') : undefined),
      onWatch() {},
      actions: { delete: body => calls.push(body) }
    }
  })
})
after(() => {
  server.close()
  rmSync(dir, { recursive: true })
})

test('serves the page and nothing outside its folder', async () => {
  assert.equal((await ask('/')).text, 'page')
  assert.equal((await ask('/../package.json')).status, 404)
  assert.equal((await ask('/%2e%2e/package.json')).status, 404)
  assert.equal((await ask('/face/abc')).headers['content-type'], 'image/jpeg')
  assert.equal((await ask('/face/nobody')).status, 404)
})

test('refuses other websites and foreign host names', async () => {
  const from = (path, dest) => ask(path, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': dest } })
  assert.equal((await from('/', 'document')).status, 200, 'a link to the page works')
  assert.equal((await from('/', 'iframe')).status, 403)
  assert.equal((await from('/', 'empty')).status, 403)
  assert.equal((await from('/media/abc', 'document')).status, 403)
  assert.equal((await from('/face/abc', 'image')).status, 403)
  assert.equal((await from('/api/live', 'document')).status, 403)
  assert.equal((await ask('/api/live', { headers: { host: 'evil.test' } })).status, 403)
  assert.equal((await ask('/api/delete', { method: 'POST', body: '{}' })).status, 415)
  assert.deepEqual(calls, [])
})

test('runs known actions only', async () => {
  const headers = { 'content-type': 'application/json' }
  assert.equal((await ask('/api/delete', { method: 'POST', headers, body: '{"uid":"abc"}' })).status, 204)
  assert.deepEqual(calls.pop(), { uid: 'abc' })
  assert.equal((await ask('/api/constructor', { method: 'POST', headers, body: '{}' })).status, 404)
})

test('serves media in ranges, so videos can seek', async () => {
  const part = async range => (await ask('/media/abc', { headers: { range } }))
  assert.equal((await part('bytes=2-4')).text, '234')
  assert.equal((await part('bytes=7-')).text, '789')
  assert.equal((await part('bytes=-2')).text, '89')
  assert.equal((await part('bytes=2-4')).headers['content-range'], 'bytes 2-4/10')
  assert.equal((await part('bytes=50-')).status, 416)
  assert.equal((await ask('/media/abc')).text, '0123456789')
  assert.equal((await ask('/media/nope')).status, 404)
})

test('HEAD returns full media headers without a body, even with a range', async () => {
  const head = await ask('/media/abc', { method: 'HEAD', headers: { range: 'bytes=2-4' } })
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-type'], 'video/mp4')
  assert.equal(head.headers['content-length'], '10')
  assert.equal(head.headers['content-range'], undefined)
  assert.equal(head.text, '')
})

test('names the page once per connection, so that later snapshots do not reload it', async () => {
  let text = ''
  const page = request(`${server.url}/api/live`, res => res.on('data', chunk => { text += chunk }))
  page.end()
  await new Promise(resolve => setTimeout(resolve, 50))
  server.emit('snapshot', { hello: 2 })
  await new Promise(resolve => setTimeout(resolve, 50))
  page.destroy()
  assert.deepEqual(text.trim().split('\n\n'), [
    'event: script\ndata: "/assets/page.js"', 'event: snapshot\ndata: {"hello":1}', 'event: snapshot\ndata: {"hello":2}'
  ])
})

test('keeps connections free however many tabs are open', async () => {
  const tabs = []
  const openTab = () => new Promise(resolve => request(`${server.url}/api/live`, res => {
    const tab = { text: '', ended: false }
    tabs.push(tab)
    res.on('data', chunk => { tab.text += chunk; resolve() }).on('end', () => { tab.ended = true })
  }).end())
  const settle = () => new Promise(resolve => setTimeout(resolve, 50))

  for (let i = 0; i < 3; i++) await openTab()
  await settle()
  assert.ok(tabs.every(({ text }) => !text.includes('rest')))
  for (let i = 0; i < 6; i++) { await openTab(); await settle() }
  assert.ok(tabs[0].text.includes('event: rest'))
  assert.ok(server.watchers() <= 5)
  assert.ok(tabs[0].ended && !tabs.at(-1).ended, 'the oldest goes, the newest stays')
})

test('notices that it is already running', async () => {
  const second = await startServer({ port: Number(new URL(server.url).port), dir, api: {}, onError() {} })
  assert.deepEqual(second, { url: server.url, running: true })
})
