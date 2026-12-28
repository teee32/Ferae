// Optional real editor drivers. Only use on test-owned documents and an isolated Lab instance.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';

export async function vim(path: string, edit: boolean) {
  const commands = edit ? ['-c', 'normal! GoHuman saved', '-c', 'wq'] : ['-c', '%print', '-c', 'q!'];
  const result = await promisify(execFile)('vi', ['-Nu', 'NONE', '-i', 'NONE', '-n', '-es', '--cmd', 'set nomodeline', ...commands, '--', path], {
    env: { PATH: process.env.PATH, VIMRUNTIME: process.env.VIMRUNTIME, LANG: 'C.UTF-8' },
  });
  if (!edit) assert.match(result.stdout, /Human saved[\s\S]*Agent continued/);
}

export async function jupyter(root: string, path: string, continueAgent: () => Promise<string>) {
  const runtime = join(root, '.runtime');
  await mkdir(runtime, { mode: 0o700 });
  const lab = spawn('jupyter-lab', ['--no-browser', '--ServerApp.ip=127.0.0.1', '--ServerApp.root_dir=' + root,
    '--LabApp.workspaces_dir=' + join(root, '.workspaces')], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, LANG: 'C.UTF-8', JUPYTER_RUNTIME_DIR: runtime,
      JUPYTER_CONFIG_DIR: join(root, '.config'), JUPYTER_DATA_DIR: join(root, '.data') }, stdio: 'ignore',
  });
  let failure: Error | undefined;
  lab.on('error', error => { failure = error; });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    let info: { url: string; token: string } | undefined;
    for (let i = 0; i < 360 && !info; i++) {
      if (failure) throw failure;
      if (lab.exitCode !== null) throw new Error('JupyterLab exited during startup');
      const name = (await readdir(runtime)).find(file => /^jpserver-\d+\.json$/.test(file));
      if (name) info = JSON.parse(await readFile(join(runtime, name), 'utf8'));
      else await delay(250);
    }
    assert.ok(info?.token);
    assert.equal(new URL(info.url).hostname, '127.0.0.1');
    const context = await browser.newContext();
    // Send the synthetic Lab token once, without putting it in any page URL.
    const login = await context.request.get(new URL('api/status', info.url).href, {
      headers: { Authorization: 'token ' + info.token }, maxRedirects: 0,
    });
    assert.equal(login.status(), 200);
    const open = async (file: string) => {
      const page = await context.newPage();
      page.setDefaultTimeout(60000);
      await page.goto(info.url + 'lab/workspaces/' + file.slice(root.length + 1).split('/')[0] + '/tree/' + file.slice(root.length + 1));
      const editor = page.locator('.jp-Notebook .jp-CodeCell .cm-content:visible').first();
      await editor.waitFor({ state: 'visible' });
      return { page, editor };
    };
    const { page, editor } = await open(path);
    await expect(editor).toContainText('x = 1');
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' + 2');
    await page.keyboard.press('Control+s');
    await expect.poll(async () => (await readFile(path, 'utf8')).includes('x = 1 + 2'), { timeout: 30000 }).toBe(true);
    await page.close();
    const next = await continueAgent();
    const reopened = await open(next);
    await expect(reopened.editor).toContainText('x = 1 + 2 + 3', { timeout: 60000 });
    await reopened.page.close();
  } finally {
    try { await browser?.close(); }
    finally {
      // Give Lab time to shut down kernels and release its runtime directory
      // before the test removes it, including after a browser startup error.
      if (lab.pid && lab.exitCode === null && lab.signalCode === null) {
        const stopped = once(lab, 'exit');
        const timeout = setTimeout(() => lab.kill('SIGKILL'), 15000);
        lab.kill('SIGTERM');
        try { await stopped; } finally { clearTimeout(timeout); }
      }
    }
  }
}
