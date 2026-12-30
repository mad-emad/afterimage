// A small local web server: static page, live events, media files. Only this computer can reach it.
import { createReadStream, readdirSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'

const HOST = '127.0.0.1'
const NAME = 'afterimage'
// A browser allows six connections to one address and every open tab holds one, so a seventh tab would stay blank.
const ROOM = 3
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8'
}
const HEADERS = {
  'X-App': NAME,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
}

/** Reads the public folder once. Only files found here can ever be served, so no path can escape it. */
function loadAssets(dir) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  return new Map(files.map(entry => {
    const path = join(entry.parentPath, entry.name)
    const url = path.slice(dir.length).replaceAll('\\', '/').replace(/^\/?/, '/')
    return [url === '/index.html' ? '/' : url, { type: TYPES[extname(path)], body: readFileSync(path) }]
  }))
}

async function sendMedia(req, res, { file, type, keep }) {
  const { size } = await stat(file)
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  let start = 0
  let end = size - 1
  if (req.method === 'GET' && range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
    if (range[1] && range[2]) end = Math.min(end, Number(range[2]))
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', keep ? 'private, max-age=31536000' : 'no-store')
  res.setHeader('Content-Type', type)
  res.setHeader('Content-Length', end - start + 1)
  if (req.method === 'HEAD') return res.end()
  createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res)
}

async function readJson(req) {
  let body = ''
  for await (const chunk of req) if ((body += chunk).length > 10_000) throw new Error('Request too large')
  return body ? JSON.parse(body) : {}
}

/**
 * `api` is `{ snapshot(), media(uid), face(id), actions: { name(body) }, onWatch() }`.
 * Returns `{ url, emit, watchers }`, or `{ url, running: true }` when Afterimage is already open.
 */
export async function startServer({ port, dir, api, onError }) {
  const assets = loadAssets(dir)
  const script = [...assets.keys()].find(name => /^\/assets\/.+\.js$/.test(name))
  const pages = new Set()
  const emit = (event, data = null) => { for (const page of pages) page.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
  let origin

  const server = createServer(async (req, res) => {
    try {
      for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value)
      const { pathname } = new URL(req.url, origin)

      // Another website open in the same browser must not read or trigger anything here. It may only link to the page.
      const site = req.headers['sec-fetch-site']
      const isLink = pathname === '/' && req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document'
      const local = [`${HOST}:${port}`, `localhost:${port}`].includes(req.headers.host)
      if (!local || (site && site !== 'same-origin' && site !== 'none' && !isLink)) return res.writeHead(403).end()

      if (req.method === 'POST') {
        const action = pathname.startsWith('/api/') && Object.hasOwn(api.actions, pathname.slice(5)) && api.actions[pathname.slice(5)]
        if (!action) return res.writeHead(404).end()
        if (req.headers['content-type'] !== 'application/json') return res.writeHead(415).end()
        await action(await readJson(req))
        return res.writeHead(204).end()
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()

      if (pathname === '/api/live') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
        if (pages.size >= ROOM) emit('rest') // tabs that nobody looks at leave
        if (pages.size >= ROOM + 2) pages.values().next().value.end() // the browser has frozen them
        res.write(`event: script\ndata: ${JSON.stringify(script)}\n\n`) // once: a tab from before an update reloads itself
        res.write(`event: snapshot\ndata: ${JSON.stringify(api.snapshot())}\n\n`)
        pages.add(res)
        res.on('close', () => pages.delete(res))
        return api.onWatch()
      }
      if (pathname.startsWith('/media/')) {
        const media = api.media(pathname.slice(7))
        return media ? await sendMedia(req, res, media) : res.writeHead(404).end()
      }
      if (pathname.startsWith('/face/')) {
        const file = api.face(pathname.slice(6))
        return file ? await sendMedia(req, res, { file, type: 'image/jpeg', keep: true }) : res.writeHead(404).end()
      }
      const asset = assets.get(pathname)
      if (!asset) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': /^\/(assets|fonts)\//.test(pathname) ? 'max-age=31536000' : 'no-cache' })
      res.end(asset.body)
    } catch (error) {
      onError(error)
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    }
  })

  for (let tries = 0; ; tries++, port++) {
    origin = `http://${HOST}:${port}`
    const taken = await new Promise((resolve, reject) => {
      server.once('error', error => (['EADDRINUSE', 'EACCES'].includes(error.code) && tries < 20 ? resolve(true) : reject(error)))
      server.listen(port, HOST, () => resolve(false))
    })
    server.removeAllListeners('error')
    if (!taken) break
    const other = await fetch(origin, { signal: AbortSignal.timeout(1500) }).catch(() => null)
    if (other?.headers.get('x-app') === NAME) return { url: origin, running: true }
  }

  return {
    url: origin,
    watchers: () => pages.size,
    emit,
    close() {
      server.close()
      server.closeAllConnections()
    }
  }
}
