// Host-only test transport. Production app/worker never calls Docker.
// The compiler remains in a network=none, read-only, resource-limited container.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const client = `const fs=require('node:fs');const r=JSON.parse(fs.readFileSync(0,'utf8'));fetch('http://127.0.0.1:8081'+r.path,{method:r.method,headers:r.headers,...(r.method==='POST'?{body:r.body}:{})}).then(async x=>process.stdout.write(JSON.stringify({status:x.status,body:await x.text()}))).catch(()=>process.exit(1));`;
export async function createCompilerBridge(container, port) {
  const server = createServer(async (req, res) => {
    if (!['/health', '/compile'].includes(req.url)) { res.writeHead(404); return res.end(); }
    const chunks = []; let length = 0;
    for await (const chunk of req) { length += chunk.length; if (length > 24 * 1024 * 1024) { res.writeHead(413); return res.end(); } chunks.push(chunk); }
    const child = spawn('docker', ['exec', '-i', container, 'node', '-e', client], { stdio: ['pipe', 'pipe', 'ignore'] });
    const output = []; let size = 0;
    child.stdout.on('data', bytes => { size += bytes.length; if (size < 48 * 1024 * 1024) output.push(bytes); else child.kill('SIGKILL'); });
    child.once('close', code => {
      if (res.destroyed) return;
      if (code !== 0) { res.writeHead(503); return res.end(JSON.stringify({ error: { code: 'compiler_unavailable', message: 'Test compiler transport is unavailable.' } })); }
      try { const result = JSON.parse(Buffer.concat(output).toString()); res.writeHead(result.status, { 'content-type': 'application/json' }); res.end(result.body); }
      catch { res.writeHead(502); res.end('{}'); }
    });
    child.once('error', () => { if (!res.headersSent) res.writeHead(503); res.end('{}'); });
    child.stdin.end(JSON.stringify({ path: req.url, method: req.method, headers: { authorization: req.headers.authorization || '', 'content-type': 'application/json' }, body: Buffer.concat(chunks).toString() }));
  });
  server.listen(port, '127.0.0.1'); await once(server, 'listening');
  return server;
}
