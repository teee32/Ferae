import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';

export function client(app: FastifyInstance, owner: Record<string, string>) {
  async function request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: object,
    status = 200, headers: Record<string, string> = {}) {
    const res = await app.inject({ method, url: '/api/v1/' + path, headers: { ...owner, ...headers }, payload });
    assert.equal(res.statusCode, status, path + ' ' + res.body.slice(0, 512));
    return res.json();
  }
  async function stage(zip: Uint8Array) {
    const boundary = randomUUID();
    const payload = Buffer.concat([Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="package.zip"\r\nContent-Type: application/zip\r\n\r\n'),
      zip, Buffer.from('\r\n--' + boundary + '--\r\n')]);
    const pkg = await request('POST', 'plugin-packages', payload, 201, { 'content-type': 'multipart/form-data; boundary=' + boundary });
    const staged = await request('POST', 'plugins', { package_id: pkg.id }, 201);
    return { pkg, staged, path: 'plugins/' + staged.id };
  }
  async function enable(path: string, grant: object) {
    const ready = await request('PUT', path + '/grant', grant);
    return request('POST', path + '/enable', { version: ready.version, catalog_digest: ready.catalog_digest });
  }
  return { request, stage, enable };
}

export async function until<T>(get: () => Promise<T>, done: (value: T) => boolean, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await get();
    if (done(value)) return value;
    if (Date.now() >= end) assert.fail('Waiting for a transition, last state ' + JSON.stringify(value).slice(0, 2000));
    await delay(40);
  }
}
