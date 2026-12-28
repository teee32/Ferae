import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePageText, pageBlocks } from '../../server/pdf/text.js';

const xml = (words: string) => `<?xml version="1.0"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html><body><doc><page width="200" height="100"><flow><block><line>${words}</line></block></flow></page></doc></body></html>`;
const word = (text: string, x = 20) => `<word xMin="${x}" yMin="10" xMax="${x + 20}" yMax="20">${text}</word>`;

test('large PDF bbox text retains safe text, page coordinates and immutable evidence', () => {
  const page = parsePageText(xml(word('Research') + word('&amp;', 40) + word('燃气轮机', 60)), 3);
  assert.equal(page.text, 'Research & 燃气轮机');
  assert.deepEqual(page.words[0]!.rect, [0.1, 0.1, 0.1, 0.1]);
  const blocks = pageBlocks(page, 'immutable-revision');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.locator.revision_id, 'immutable-revision');
  assert.equal(blocks[0]!.locator.page, 3);
  assert.equal(blocks[0]!.locator.quote, page.text);
});

test('large PDF bbox parser rejects unsafe entities and malformed geometry', () => {
  assert.throws(() => parsePageText('<!DOCTYPE html [<!ENTITY file SYSTEM "file:///etc/passwd">]>' + xml(word('&file;')), 1), /安全限制/u);
  assert.throws(() => parsePageText(xml(word('x')).replace('width="200"', 'width="NaN"'), 1), /尺寸/u);
  assert.throws(() => parsePageText(xml(word('x')).replace('xMax="40"', 'xMax="-1"'), 1), /坐标/u);
  assert.throws(() => parsePageText('<html><body /></html>', 1), /单页/u);
});

test('large PDF text blocks remain bounded for unusually long tokens and empty pages', () => {
  assert.deepEqual(pageBlocks(parsePageText(xml(''), 1), 'revision'), []);
  assert.deepEqual(parsePageText(xml(word('outside', 220)), 1).words, []);
  const blocks = pageBlocks(parsePageText(xml(word('A'.repeat(5000))), 2), 'revision');
  assert.equal(blocks.length, 3);
  assert.ok(blocks.every(block => block.text.length <= 1800 && block.locator.rects?.length));
  assert.equal(blocks.map(block => block.text).join(''), 'A'.repeat(5000));
});
