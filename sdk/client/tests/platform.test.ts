import assert from 'node:assert/strict';
import test from 'node:test';
import { connect } from '../src/domain/platform/index.js';

test('the frontend SDK prefers Ferae and can connect to a previous worker host', t => {
  const previous = Object.freeze({ ready: Promise.resolve() });
  const current = Object.freeze({ ready: Promise.resolve() });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'Ferae');
    Reflect.deleteProperty(globalThis, 'Vibe');
  });
  assert.throws(connect, /Ferae frontend host/);
  Object.defineProperty(globalThis, 'Vibe', { configurable: true, value: previous });
  assert.equal(connect(), previous);
  Object.defineProperty(globalThis, 'Ferae', { configurable: true, value: current });
  assert.equal(connect(), current);
  Reflect.deleteProperty(globalThis, 'Vibe');
  assert.equal(connect(), current);
});
