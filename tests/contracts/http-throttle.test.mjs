import assert from 'node:assert/strict';
import test from 'node:test';

// A fresh process per test file ensures this ceiling cannot affect other tests.
process.env.RATE_LIMIT_PER_MINUTE = '1';
process.env.FERAE_RATE_LIMIT_PER_MINUTE = '1';

test('anonymous throttling returns a stable JSON code and a retry interval before opening a stream', async t => {
  const { createApp } = await import('../../server/app.ts');
  const app = await createApp({ logger: false });
  t.after(() => app.close());
  const url = '/api/v1/system/capabilities';
  const first = await app.inject({ url });
  assert.equal(first.statusCode, 200);
  const throttled = await app.inject({ url, headers: { accept: 'text/event-stream' } });
  assert.equal(throttled.statusCode, 429);
  assert.match(throttled.headers['content-type'], /^application\/json/);
  assert.equal(throttled.json().error.code, 'RATE_LIMITED');
  const wait = Number(throttled.headers['retry-after']);
  assert(wait > 0 && wait <= 60);

  const { paths } = JSON.parse(JSON.stringify(app.swagger()));
  const response = paths[url].get.responses;
  for (const operation of [paths['/health'].get, paths[url].get, paths['/api/v1/documents/{id}/file'].head]) {
    assert.equal(operation.responses[429].headers['Retry-After'].schema.type, 'string');
  }
  assert.equal(response[429].content['application/json'].schema.$ref, '#/components/schemas/ApiError');
  assert.equal(response.default.content['application/json'].schema.$ref, '#/components/schemas/ApiError');
  const chunk = paths['/api/v1/uploads/{id}/chunks/{index}'].put;
  for (const code of [410, 507])
    assert.equal(chunk.responses[code].content['application/json'].schema.$ref, '#/components/schemas/ApiError');
});
