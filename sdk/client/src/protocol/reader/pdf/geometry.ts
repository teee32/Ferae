import type { Locator } from '../types.js';

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 3;
export const ZOOM_STEP = 0.15;
/** pdf.js reserves this width for the scrollbar when page borders stay on. */
export const SCROLLBAR_PADDING = 40;

export function clampZoom(value: number): number {
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
  return Math.round(clamped * 100) / 100;
}

export function pdfProgress(page: number, pages: number): number {
  if (pages <= 1) return 0;
  return (page - 1) / (pages - 1);
}

export function pageFromLocator(locator: Locator | null | undefined, pages: number): number {
  const pageValue = locator?.page;
  const indexValue = locator?.page_index;
  const raw = typeof pageValue === 'number' && Number.isFinite(pageValue)
    ? pageValue
    : typeof indexValue === 'number' && Number.isFinite(indexValue) ? indexValue + 1 : 1;
  const page = Math.trunc(raw);
  const max = pages > 0 ? pages : Math.max(page, 1);
  return Math.min(Math.max(1, page), max);
}

/**
 * Intra-page anchor. Position locators are stored as JSON objects and the server
 * keeps unknown fields, so these survive a round trip. Absent on older positions.
 */
export function readViewOffset(locator: Locator | null | undefined): { top: number; left: number } | null {
  const top = locator?.view_top;
  if (typeof top !== 'number' || !Number.isFinite(top)) return null;
  const left = locator?.view_left;
  return {
    top: Math.min(1, Math.max(0, top)),
    left: typeof left === 'number' && Number.isFinite(left) ? Math.min(1, Math.max(0, left)) : 0,
  };
}

export function clampUnitRect(rect: number[]): [number, number, number, number] | null {
  if (rect.length < 4) return null;
  const [rawX, rawY, rawW, rawH] = rect;
  if (typeof rawX !== 'number' || typeof rawY !== 'number' || typeof rawW !== 'number' || typeof rawH !== 'number') {
    return null;
  }
  if (![rawX, rawY, rawW, rawH].every(Number.isFinite)) return null;
  const round = (value: number) => Math.round(value * 10000) / 10000;
  const x = round(Math.min(1, Math.max(0, rawX)));
  const y = round(Math.min(1, Math.max(0, rawY)));
  const width = round(Math.min(1 - x, Math.max(0, rawW)));
  const height = round(Math.min(1 - y, Math.max(0, rawH)));
  if (width <= 0 || height <= 0) return null;
  return [x, y, width, height];
}

/** Citation rectangles are page-relative. Keep a little context above
 * the first cited line, without scrolling the next page into view. */
export function pdfTargetOffset(locator: Locator | null | undefined,
  page: { width: number; height: number } | undefined, viewport: Pick<HTMLElement, 'clientWidth' | 'clientHeight'>) {
  const saved = readViewOffset(locator);
  if (saved) return saved;
  if (locator?.source_block_id && page && Array.isArray(locator.rects)) {
    for (const raw of locator.rects) {
      const rect = Array.isArray(raw) && clampUnitRect(raw);
      if (!rect) continue;
      const fraction = (start: number, size: number, visible: number) => {
        const span = size > 0 ? Math.min(1, visible / size) : 1;
        return Math.max(0, Math.min(start - 0.15 * span, 1 - span));
      };
      return {
        top: fraction(rect[1], page.height, viewport.clientHeight),
        left: fraction(rect[0], page.width, viewport.clientWidth),
      };
    }
  }
  return { top: 0, left: 0 };
}

export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
