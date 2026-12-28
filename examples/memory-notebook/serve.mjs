import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

export const origin = 'http://localhost:4334'
const files = new Map([
  ['/', 'public/index.html'], ['/theme.css', 'public/theme.css'], ['/notebook.js', 'public/notebook.js'],
  ...['browser.js', 'hash-worker.js', 'THIRD_PARTY_NOTICES.txt'].map(file =>
    ['/sdk/' + file, 'node_modules/@ferae/client/dist/' + file])
])
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', txt: 'text/plain' }

export async function start() {
  const server = createServer(async (req, res) => {
    const file = files.get(req.url)
    if (!file || req.method !== 'GET' || req.headers.host !== 'localhost:4334') {
      res.writeHead(404).end()
      return
    }
    try {
      const content = await readFile(new URL(file, import.meta.url))
      const csp = file.endsWith('hash-worker.js')
        ? "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'"
        : "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' http://localhost:4333; worker-src 'self'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
      res.writeHead(200, {
        'Content-Type': types[file.split('.').at(-1)] + '; charset=utf-8',
        'Cache-Control': 'no-store', 'Content-Security-Policy': csp,
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'
      }).end(content)
    } catch { res.writeHead(500).end() }
  })
  server.listen(4334, '127.0.0.1')
  await once(server, 'listening')
  return server
}

if (pathToFileURL(process.argv[1]).href === import.meta.url) {
  await start()
  console.log(origin)
}
