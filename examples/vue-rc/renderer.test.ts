import assert from 'node:assert/strict';
import test from 'node:test';
import { defineComponent, h, nextTick, ref } from '@vue/runtime-core';
import type { Block } from '../../domain-sdk/platform/index.js';
import { block, mount } from './renderer.js';

test('Vue patches and reorders a single list of SDK blocks, then releases the mount', async () => {
  const renders: Block[][] = [];
  const names = ref(['a', 'b']);
  const display = ref(true);
  const List = defineComponent(() => () => names.value.map(name => block(name, { type: 'text', text: name })));
  const Root = defineComponent(() => () => [
    block('state', { type: 'status', text: 'Count ' + names.value.length }),
    display.value ? h(List) : null,
  ]);
  const close = mount({ render: blocks => renders.push(blocks) }, Root);
  await nextTick();
  assert.deepEqual(renders, [[
    { type: 'status', text: 'Count 2' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' },
  ]]);
  names.value = ['b', 'a', '<b>plain</b>'];
  await nextTick();
  assert.deepEqual(renders[1], [
    { type: 'status', text: 'Count 3' }, { type: 'text', text: 'b' }, { type: 'text', text: 'a' },
    { type: 'text', text: '<b>plain</b>' },
  ]);
  display.value = false;
  await nextTick();
  assert.deepEqual(renders[2], [{ type: 'status', text: 'Count 3' }]);
  names.value = ['pending'];
  close();
  await nextTick();
  assert.equal(renders.length, 3);
});
