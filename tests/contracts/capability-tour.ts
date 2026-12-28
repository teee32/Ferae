import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

/** Extend the opt-in visual tour with the actual domain test runs. Call
 * only on sample documents and results. Never capture the token dialog. */
export async function domainScreen(page: Page, name: string, focus?: Locator) {
  if (process.env.FERAE_VISUAL_TOUR !== '1') return;
  const info = test.info();
  const directory = resolve(process.env.FERAE_VISUAL_TOUR_DIR || info.outputPath('tour'));
  await mkdir(directory, { recursive: true });
  await page.mouse.move(0, 0);
  if (focus) await focus.scrollIntoViewIfNeeded();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth),
    name + ' should fit the workspace').toBeLessThanOrEqual(page.viewportSize()!.width);
  const file = 'domain-' + name + '.png';
  const path = join(directory, file);
  await page.screenshot({ path, animations: 'disabled' });
  await info.attach(file, { path, contentType: 'image/png' });
}
