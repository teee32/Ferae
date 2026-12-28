import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

export async function serve(address, port, blocked = () => false) {
  const { origin, hostname, protocol } = new URL(address)
  if (address !== origin || hostname !== 'localhost' || !['http:', 'https:'].includes(protocol))
    throw new Error('只允许专用 localhost 实例的 origin')
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('请指定客户端端口')
  const staticFiles = new Map()
  for (const file of ['index.html', 'app.css', 'main.js', 'reader.js', 'research.js']) {
    staticFiles.set('/' + file, new URL('public/' + file, import.meta.url))
  }
  for (const file of ['browser.js', 'hash-worker.js', 'THIRD_PARTY_NOTICES.txt']) {
    staticFiles.set('/' + file, new URL('node_modules/@ferae/client/dist/' + file, import.meta.url))
  }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const name = path === '/' ? '/index.html' : path
    if (
      req.headers.host !== 'localhost:' + port ||
      req.method !== 'GET' ||
      (!staticFiles.has(name) && name !== '/connection.js')
    )
      return res.writeHead(404).end()
    const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript', txt: 'text/plain' }
    const worker = name === '/hash-worker.js'
    const scripts = blocked(worker) ? "script-src 'self'" : "script-src 'self' 'wasm-unsafe-eval'"
    const csp = worker ? "default-src 'none'; " + scripts :
      "default-src 'self'; " + scripts + "; worker-src 'self'; img-src 'self' data:; connect-src 'self' " +
      origin + "; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    try {
      const body =
        name === '/connection.js'
          ? 'export default ' + JSON.stringify(origin)
          : await readFile(staticFiles.get(name))
      res
        .writeHead(200, {
          'Content-Type': mime[name.split('.').at(-1)] + '; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': csp,
        })
        .end(body)
    } catch {
      res.writeHead(500).end()
    }
  })
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok))
  return server
}
if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , api, port] = process.argv
  await serve(api, Number(port))
  console.log('本地阅读客户端已启动')
}
