import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampUnitRect, clampZoom, pageFromLocator, pdfProgress, pdfTargetOffset, readViewOffset,
} from '../../sdk/client/src/protocol/reader/pdf/geometry.ts';

test('pdf progress stays on the page, not the offset inside it', () => {
  assert.equal(pdfProgress(1, 1), 0);
  assert.equal(pdfProgress(1, 3), 0);
  assert.equal(pdfProgress(2, 3), 0.5);
  assert.equal(pdfProgress(3, 3), 1);
});

test('pdf page locators prefer page over page_index and stay in range', () => {
  assert.equal(pageFromLocator({ page: 4, page_index: 0 }, 10), 4);
  assert.equal(pageFromLocator({ page_index: 2 }, 10), 3);
  assert.equal(pageFromLocator({ page: 99 }, 5), 5);
  assert.equal(pageFromLocator(undefined, 0), 1);
});

test('view offset is kept only when the locator has a finite top', () => {
  assert.equal(readViewOffset({ page: 2 }), null);
  assert.deepEqual(readViewOffset({ view_top: 0.25, view_left: 1.4 }), { top: 0.25, left: 1 });
  assert.deepEqual(readViewOffset({ view_top: -3 }), { top: 0, left: 0 });
});

test('unit rects stay inside the page', () => {
  assert.deepEqual(clampUnitRect([0.2, 0.3, 0.4, 0.1]), [0.2, 0.3, 0.4, 0.1]);
  assert.deepEqual(clampUnitRect([-0.1, 0.9, 2, 0.5]), [0, 0.9, 1, 0.1]);
  assert.equal(clampUnitRect([0, 0, 0, 0.2]), null);
});

test('PDF citations open on the first usable rectangle without displacing an explicit reading offset', () => {
  const page = { width: 1000, height: 2000 };
  const viewport = { clientWidth: 600, clientHeight: 800 };
  const locator = { source_block_id: 'evidence', rects: [[0, 0, 0, 0], [0.86, 0.91, 0.07, 0.01]] };
  assert.deepEqual(pdfTargetOffset(locator, page, viewport), { left: 0.4, top: 0.6 });
  const start = { top: 0, left: 0 };
  assert.deepEqual(pdfTargetOffset(locator, { width: 400, height: 500 }, viewport), start);
  assert.deepEqual(pdfTargetOffset({ rects: locator.rects }, page, viewport), start);
  assert.deepEqual(pdfTargetOffset({ ...locator, rects: [[0, 1, 0, 0]] }, page, viewport), start);
  assert.deepEqual(pdfTargetOffset({ ...locator, view_top: 0.1, view_left: 0.3 }, page, viewport), { top: 0.1, left: 0.3 });
});

test('zoom steps match the fit-relative control', () => {
  assert.equal(clampZoom(1 + 0.15), 1.15);
  assert.equal(Math.round(clampZoom(1.15) * 100), 115);
  assert.equal(clampZoom(9), 3);
  assert.equal(clampZoom(0.1), 0.5);
});
