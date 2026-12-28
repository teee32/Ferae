import assert from 'node:assert/strict';
import test from 'node:test';
import { replacementConflicts } from '../../server/edits/policy.js';
import { catalog, registerEditObjects } from '../../server/edits/objects.js';

test('stable paragraph survives prefix insertion and fails closed on ambiguity or rewrite', () => {
  const content = '# 第一章\n\n定稿。\n\n草稿。\n\n## 注释\n\n附注。\n\n# 第二章\n';
  const initial = catalog('book.md', content);
  const target = initial.items.find(item => item.kind === 'paragraph')!;
  const chapter = initial.items.find(item => item.kind === 'chapter' && item.start === 0)!;
  assert.equal(chapter.end, content.indexOf('# 第二章'));
  const next = '新序言。\n\n' + content;
  const moved = catalog('book.md', next).resolve(target);
  assert.equal(next.slice(moved.start, moved.end), '定稿。');
  const rules = [{ id: 'fixed', path: 'book.md', ...target }];
  assert.deepEqual(replacementConflicts('book.md', content, next, rules), []);
  const relocated = content.replace('定稿。','新内容。') + '\n定稿。';
  assert.equal(replacementConflicts('book.md', content, relocated, rules)[0].reason, 'protected');
  for (const changed of ['定稿。\n\n' + next, next.replace('定稿。', '重写。')]) {
    assert.throws(() => catalog('book.md', changed).resolve(target), { code: 'ambiguous_object' });
  }
});

test('JSON fields have escaped names, exact value spans and no ambiguous duplicate keys', () => {
  const text = '{"a/b":{"~voltage":9007199254740993},"ports":[1]}';
  const target = catalog('board.json', text).resolve({ kind: 'field', object_id: '/a~1b/~0voltage' });
  assert.equal(text.slice(target.start, target.end), '9007199254740993');
  for (const bad of ['{"x":2,"\\u0078":3}', '{"a":3,}', 'not json']) {
    assert.deepEqual(catalog('board.json', bad).unavailable, ['field']);
  }
});

test('domain provider locates a named value without a host-side format switch', () => {
  const provider = {
    kind: 'example.encoding',
    supports: (path: string) => path.endsWith('.txt'),
    locate: (_: string, text: string) => [...text.matchAll(/^encoding=(.+)$/gmu)].map(match => ({
      object_id: 'encoding', start: match.index + 9, end: match.index + match[0].length,
    })),
  };
  registerEditObjects(provider);
  assert.throws(() => registerEditObjects(provider));
  const content = 'title=Book\nencoding=UTF-8';
  const value = catalog('settings.txt', content).resolve({ kind: provider.kind, object_id: 'encoding' });
  assert.equal(content.slice(value.start, value.end), 'UTF-8');
});

test('whole-file checks compare actual protected values, nested chapters and stable domain IDs', () => {
  const path = 'board.json', json = '{"supply":{"voltage":5},"encoding":"utf8"}';
  const rule = { id: 'fixed', path, kind: 'field', object_id: '/supply/voltage' };
  const check = (after: string) => replacementConflicts(path, json, after, [rule]);
  assert.deepEqual(check('{"encoding":"ascii","supply":{"voltage":5}}'), []);
  for (const after of ['{}', '{"supply":{"voltage":null}}', '{"supply":{"voltage":3,"voltage":5}}',
    '{"supply":{"voltage":"5"}}', '{"supply":{"voltage":5},}', 'invalid']) {
    assert.equal(check(after)[0].boundary_id, 'fixed');
  }
  const book = '# A\n\nPart\n\n## B\n\nNested\n\n# C\n\nEditable';
  const chapter = catalog('a.md', book).items.find(o => o.kind === 'chapter' && o.start === 0)!;
  const protect = [{ ...chapter, path: 'a.md', id: 'chapter-a' }];
  assert.deepEqual(replacementConflicts('a.md', book, book.replace('Editable','Done'), protect), []);
  assert.equal(replacementConflicts('a.md', book, book.replace('Nested','Rewrite'), protect)[0].reason, 'protected');
  const external = { ...rule, kind: 'uninstalled.provider' };
  assert.equal(replacementConflicts(path, json, '{}', [external])[0].reason, 'needs_confirmation');
});

test('an extension cannot silently return invalid spans, or assign an ID to two values', () => {
  const path = 'sample.txt';
  registerEditObjects({
    kind: 'test.setting', supports: name => name === path,
    locate: (_, text) => text.split(';').map(value => ({
      object_id: 'fixed', start: 0, end: value === 'bad' ? text.length + 1 : value.length,
    })),
  });
  const locked = [{ id: 'rule', path, kind: 'test.setting', object_id: 'fixed' }];
  assert.equal(replacementConflicts(path, 'key', 'bad', locked)[0].reason, 'protected');
  assert.equal(replacementConflicts(path, 'key', 'key;key', locked)[0].reason, 'protected');
  assert.equal(replacementConflicts(path, 'key;key', 'key', locked)[0].reason, 'needs_confirmation');
});

test('a domain range must not split a UTF-16 surrogate pair', () => {
  const path = 'icons.settings';
  registerEditObjects({
    kind: 'test.icon', supports: name => name === path,
    locate: () => [{ object_id: 'icon', start: 0, end: 1 }],
  });
  assert.deepEqual(catalog(path, 'A').unavailable, []);
  assert.deepEqual(catalog(path, '📖').unavailable, ['test.icon']);
  const rule = { id: 'symbol', path, kind: 'test.icon', object_id: 'icon' };
  assert.equal(replacementConflicts(path, '📖', 'B', [rule])[0].reason, 'needs_confirmation');
});
