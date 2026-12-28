import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { createCanvas } from '@napi-rs/canvas';
import { epubCover, renderCover } from '../../server/research/covers.js';
import { pdfFixture } from '../support/fixtures.mjs';

function epub(image: Uint8Array, href = 'images/cover.png', legacy = false) {
  return zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>'),
    'OPS/content.opf': strToU8(`<package><metadata>${legacy ? '<meta name="cover" content="book-cover"/>' : ''}</metadata><manifest><item id="book-cover" href="${href}" media-type="image/png" ${legacy ? '' : 'properties="cover-image"'}/></manifest></package>`),
    'OPS/images/cover.png': image,
  });
}

test('covers render bounded real PDF and PNG thumbnails in an isolated worker', async () => {
  const png = await renderCover(pdfFixture(), 'pdf');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.ok(png.readUInt32BE(16) <= 384);
  assert.ok(png.readUInt32BE(20) <= 512);
  const canvas = createCanvas(1024, 1024);
  canvas.getContext('2d').fillRect(0, 0, 1024, 1024);
  const image = await renderCover(canvas.toBuffer('image/png'), 'image');
  assert.equal(image.readUInt32BE(16), 384);
  assert.equal(image.readUInt32BE(20), 384);
});

test('EPUB cover follows local EPUB 3 and legacy cover metadata', () => {
  const image = new Uint8Array([1, 2, 3]);
  assert.deepEqual(epubCover(epub(image)), image);
  assert.deepEqual(epubCover(epub(image, 'images/cover.png', true)), image);
  assert.throws(() => epubCover(epub(image, 'https://example.org/private.png')), /EPUB/u);
  assert.throws(() => epubCover(epub(image, '../../private.png')), /上级/u);
  assert.equal(epubCover(epub(image, 'images/missing.png')), null);
});

test('thumbnail decoder rejects active, malformed and oversized image input', async () => {
  await assert.rejects(renderCover(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///etc/passwd"/></svg>'), 'image'));
  const bomb = Buffer.alloc(24);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(bomb);
  bomb.writeUInt32BE(100_000, 16); bomb.writeUInt32BE(100_000, 20);
  await assert.rejects(renderCover(bomb, 'image'));
  await assert.rejects(renderCover(Buffer.from('not a pdf'), 'pdf'));
});
