import { chromium, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { readFile, mkdir } from 'node:fs/promises';
import { createWorkbench } from '../../server/workbench/http.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';
import { extensions } from '../../server/workbench/registry.js';
import { chatProvider } from '../../server/workbench/provider.js';

const live = process.argv.includes('--live');
const { WORKBENCH_MODEL_URL: base, WORKBENCH_MODEL: model, WORKBENCH_MODEL_KEY: credential } = process.env;
if (live && (!base || !model)) throw Error('Set WORKBENCH_MODEL_URL and WORKBENCH_MODEL for --live');
const key = randomUUID();
const editor = randomUUID();
const app = createWorkbench({
  database: ':memory:',
  provider: live ? chatProvider(base!, model!, credential) : undefined,
  tokens: { owner: key, editor },
  host: new LocalEnvironment(),
  environments: ['local'],
  extensions,
});
// Host the historical test driver only for this browser regression.
for (const [file, contentType] of Object.entries({
  'index.html': 'text/html', 'app.js': 'text/javascript', 'style.css': 'text/css',
})) {
  app.get(file === 'index.html' ? '/' : '/' + file, async (_, reply) =>
    reply.type(contentType + '; charset=utf-8').send(await readFile(resolve('tests/workbench/fixtures/client', file))));
}
const url = await app.listen({ port: 0, host: '127.0.0.1' });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const page = await browser.newPage({ viewport: { width: 1366, height: 920 } });
const failures: string[] = [];
page.on('pageerror', (e) => failures.push(e.message));
page.setDefaultTimeout(8000);
const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
const ready = () =>
  page.waitForFunction(
    () => !document.querySelector('main')?.inert && !document.querySelector('section')?.inert,
  );
const capture = async (name: string) => {
  await page.screenshot({ path: 'work/browser/' + name + '.png', fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
};
await mkdir('work/browser', { recursive: true });
try {
  await page.goto(url);
  await page.locator('#token').fill(key);
  await click('连接工作区');
  await click('生成电路');
  await expect(page.locator('#capacitanceNF')).toHaveValue('10');
  await page.locator('#capacitanceNF').fill('22');
  await click('保存参数');
  await ready();
  if (await page.locator('#retune').isVisible()) {
    await click('仅仿真');
    await expect(page.locator('#measurement')).toContainText('未通过');
    await click('重选电阻并仿真');
    await expect(page.locator('#measurement')).toContainText('999.999');
    await expect(page.locator('#resistanceOhm')).toHaveValue('7234.32');
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#bode')!.naturalWidth > 0);
    await capture('circuit');
    await page.setViewportSize({ width: 390, height: 844 });
    await capture('circuit-phone');
    await page.setViewportSize({ width: 1366, height: 920 });
    await page.locator('#historyFile').selectOption('bode.svg');
    await page.locator('#history button').last().click();
    const plot = page.locator('#historyChart');
    await expect(plot).toBeVisible();
    await page.waitForFunction(
      () => document.querySelector<HTMLImageElement>('#historyChart')!.naturalWidth > 0,
    );
    const older = page.waitForEvent('download');
    await click('下载此版');
    expect(await readFile(await (await older).path(), 'utf8')).toContain('fc = 454.523 Hz');
    await capture('previous-plot');
    await click('关闭');
    await page.locator('#historyFile').selectOption('circuit.json');
    await page.locator('#history button').last().click();
    await expect(page.locator('#content')).toContainText('capacitanceNF');
    page.once('dialog', (d) => d.accept());
    await click('恢复为新版');
    await expect(page.locator('#capacitanceNF')).toHaveValue('10');
    await expect(page.locator('#response')).toBeHidden();
  } else console.log('SKIP ngspice unavailable');
  await click('手稿');
  const body = page.locator('#body');
  const opening = '# 海边\n\n“我们走吧。”';
  const uploadChapter = async (buffer: Buffer) =>
    page.locator('#importWriting').setInputFiles({ name: 'first.md', mimeType: 'text/markdown', buffer });
  await uploadChapter(Buffer.from(opening));
  await expect(body).toHaveValue(opening);
  await click('保存手稿');
  await ready();
  await uploadChapter(Buffer.from([0xff]));
  await expect(page.getByRole('alert')).toContainText('UTF-8');
  await expect(body).toHaveValue(opening);
  const hand = '# 海边\n\n“不，我要等到落潮。”';
  await body.fill(hand);
  await click('保存手稿');
  await click('离线结构练习');
  await expect(page.locator('#review ins')).toHaveCount(2);
  for (const part of await page.locator('#review ins').all()) await expect(part).toContainText('等到落潮');
  for (const n of [1, 2]) {
    const group = page.getByRole('group', { name: new RegExp('候选 ' + n) });
    await expect(group.getByRole('button', { name: '采纳候选 ' + n })).toBeEnabled();
  }
  // An owner can protect a file while a proposal is already waiting.
  await page.locator('#history .revision').filter({ hasText: '当前' }).getByRole('button').click();
  await click('管理 Agent 编辑保护');
  await page.getByLabel('保护对象').selectOption({ label: '整个文件' });
  await click('保护所选对象');
  await expect(page.locator('#protections')).toContainText('已保护 · 整个文件');
  await ready();
  await click('关闭');
  await expect(page.getByRole('button', { name: '采纳候选 1' })).toBeDisabled();
  await expect(page.getByRole('button', { name: '采纳候选 2' })).toBeDisabled();
  await expect(body).toHaveValue(hand);
  await page.locator('#history .revision').filter({ hasText: '当前' }).getByRole('button').click();
  await click('管理 Agent 编辑保护');
  await click('解除保护');
  await expect(page.locator('#protections')).not.toContainText('已保护 · 整个文件');
  await ready();
  await click('关闭');
  await expect(page.getByRole('button', { name: '采纳候选 1' })).toBeEnabled();
  await capture('writing');
  await page.setViewportSize({ width: 390, height: 844 });
  await capture('writing-phone');
  await page.setViewportSize({ width: 1366, height: 920 });
  await click('全部拒绝');
  await expect(body).toHaveValue(hand);
  const download = page.waitForEvent('download');
  await click('导出 Markdown');
  expect(await readFile(await (await download).path(), 'utf8')).toEqual(hand);
  if (live) {
    // Deliberately opt-in. Only synthetic data is sent to the configured provider.
    await click('生成两个结尾');
    const candidates = page.locator('#review pre');
    await expect(candidates).toHaveCount(2, { timeout: 95000 });
    const [one, two] = await candidates.allTextContents();
    expect(two).not.toEqual(one);
    for (const value of [one, two]) {
      expect(value.startsWith(hand + '\n\n')).toBe(true);
      expect(value).not.toContain('我们走吧');
    }
    await capture('writing-model');
    await click('采纳候选 2');
    await expect(body).toHaveValue(two);
    const exported = page.waitForEvent('download');
    await click('导出 Markdown');
    expect(await readFile(await (await exported).path(), 'utf8')).toEqual(two);
    console.log('Live manuscript review and export passed', model);
  } else {
    await click('离线结构练习');
    await click('采纳候选 2');
    await expect(body).toHaveValue(
      hand + '\n\n录音里又响起那句话：“不，我要等到落潮。”\n\n我按下暂停。隔壁的声音却没有停。\n',
    );
  }
  // The author can keep writing while an alternative is under review.
  await click('离线结构练习');
  await expect(page.locator('#review .candidate')).toHaveCount(2);
  await ready();
  const later = (await body.inputValue()) + '\n我又手写了一段。';
  await body.fill(later);
  await click('保存手稿');
  await expect(page.getByRole('button', { name: '采纳候选 1' })).toBeDisabled();
  await click('全部拒绝');
  await expect(body).toHaveValue(later);
  await click('环境');
  await click('生成清单建议');
  await click('采纳候选 1');
  await expect(page.locator('#manifest')).toHaveValue(/ngspice/);
  await click('执行验证');
  await expect(page.locator('#checks')).toContainText('actual', { timeout: 30000 });
  await click('文件');
  await page
    .locator('#upload')
    .setInputFiles({ name: 'main.mjs', mimeType: 'text/javascript', buffer: Buffer.from('const x=1;') });
  await click('检查 main.mjs 语法');
  await expect(page.locator('#library')).toContainText('syntax.json');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('files-phone');
  // Leave a private draft open, revoke the grant in another session and
  // make sure even the on-screen copy disappears on the next request.
  const space = await page.locator('#space').inputValue();
  const grant = async (allow: boolean) => {
    const response = await page.request.post(url + '/api/v1/workspaces/' + space + '/access', {
      headers: { authorization: 'Bearer ' + key },
      data: { actor: 'editor', allow },
    });
    expect(response.status()).toBe(200);
  };
  await grant(true);
  await click('退出');
  await page.locator('#token').fill(editor);
  await click('连接工作区');
  await click('手稿');
  await expect(body).toHaveValue(/等到落潮/);
  await grant(false);
  await click('刷新');
  await expect(page.locator('#login')).toBeVisible();
  await expect(body).toHaveValue('');
  await expect(page.locator('#runs')).toBeEmpty();
  expect(failures).toEqual([]);
  console.log('Browser checks passed');
} catch (error) {
  console.log(
    failures,
    await page.locator('#error').textContent(),
    await page.locator('#status').textContent(),
  );
  await page.screenshot({ path: 'work/browser/failure.png', fullPage: true });
  throw error;
} finally {
  await browser.close();
  await app.close();
}
