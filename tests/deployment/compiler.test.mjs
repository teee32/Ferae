import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { validateProject, createCompilerServer, compileProject } from '../../deploy/compiler/service.mjs';

const file = (name = 'main.tex', text = '\\documentclass{article}\\begin{document}Gas turbine\\end{document}') => ({ path: name, content_base64: Buffer.from(text).toString('base64') });
test('compiler accepts nested regular source files and rejects traversal, collisions and unsafe payloads', () => {
  assert.equal(validateProject({ files: [file('paper/main.tex')], main_file: 'paper/main.tex' }).files.length, 1);
  for (const name of ['../main.tex', '/tmp/main.tex', 'paper/../main.tex', 'paper\\main.tex', '.ferae-output/main.tex', '.vibe-output/main.tex', 'a//main.tex', 'main.sh']) {
    assert.throws(() => validateProject({ files: [file(name)], main_file: name }));
  }
  assert.throws(() => validateProject({ files: [file(), file()], main_file: 'main.tex' }));
  assert.throws(() => validateProject({ files: [{ path: 'main.tex', content_base64: '!invalid' }], main_file: 'main.tex' }));
  assert.throws(() => validateProject({ files: [file()], main_file: 'missing.tex' }));
  assert.throws(() => validateProject({ files: [file('main.tex', 'x'.repeat(8 * 1024 * 1024 + 1))], main_file: 'main.tex' }));
});

test('compiler requires an exact Bearer credential and surfaces unavailable engines', async () => {
  const token = 'compiler-test-credential-1234567890';
  const server = createCompilerServer({ token, compile: project => compileProject(project, { binary: '/no/such/xelatex' }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(url + '/health')).status, 200);
    for (const authorization of ['', token, 'Bearer wrong']) {
      assert.equal((await fetch(url + '/compile', { method: 'POST', headers: { authorization }, body: '{}' })).status, 401);
    }
    const response = await fetch(url + '/compile', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ files: [file()], main_file: 'main.tex' }) });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'compiler_unavailable');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
