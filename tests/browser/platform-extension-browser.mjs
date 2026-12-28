// Separate client origin + published SDK entrypoints + a real, isolated API.
// Only explicitly enumerated, reviewed local examples are built by this test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { expect } from '@playwright/test';
import { build } from 'esbuild';
import { unzipSync } from 'fflate';
import { availablePort, browserAPI, browserProject, startSource } from './platform-browser-fixture.mjs';
import { clientOrigin, withWorkspaceMember } from '../agents/platform-participant.js';
import { browserOwner } from '../agents/platform-planner-login.mjs';
import { isolate } from '../database/platform-release-fixture.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);

async function hostBundle() {
  const { outputFiles } = await build({
    entryPoints: ['sdk/extension-host/dist/index.js'], bundle: true, write: false,
    target: 'es2023', platform: 'browser', format: 'esm',
    // The existing SDK import map supplies a single client and error class.
    plugins: [{ name: 'same-client', setup(build) {
      build.onResolve({ filter: /^@ferae\/client$/ }, args => ({ path: args.path, external: true }));
    } }],
  });
  assert.equal(outputFiles.length, 1);
  return outputFiles[0].contents;
}

async function packageExample(data, name) {
  const path = join(data, name + '.zip');
  const source = join(data, 'cli-studio');
  if (name === 'cli-notes') {
    const cli = (...args) => run(process.execPath, ['--import', 'tsx', '--import', './scripts/env-development.mjs',
      'domain-sdk/cli.ts', ...args], { env: { PATH: process.env.PATH } });
    await cli('init', source, '--reading', '--name', name);
    await cli('check', source);
  }
  const entries = {
    'cli-notes': ['domain-sdk/cli.ts', 'pack', source],
    'isolated-scenario': ['domain-sdk/adapters/scenario/build.mjs'],
    'vue-rc-filter': ['examples/vue-rc/build.mjs'],
    'isolated-csv': ['domain-sdk/cli.ts', 'pack', 'domain-sdk/examples/isolated-csv'],
    'isolated-writing': ['domain-sdk/cli.ts', 'pack', 'domain-sdk/examples/isolated-writing'],
    'isolated-budget': ['domain-sdk/cli.ts', 'pack', 'domain-sdk/examples/isolated-budget'],
  };
  const { stdout } = await run(process.execPath, ['--import', 'tsx', '--import', './scripts/env-development.mjs',
    ...entries[name], '--out', path], { env: { PATH: process.env.PATH } });
  const bytes = await readFile(path);
  const files = unzipSync(bytes);
  const worker = sha(files['ui/main.js']);
  assert.equal(JSON.parse(Buffer.from(files['plugin.json'])).name, name);
  if (name === 'cli-notes') assert.equal(worker, sha(await readFile(join(source, 'ui/main.js'))));
  if (entries[name].length === 1) {
    assert.deepEqual(Object.keys(files).sort(), ['NOTICE.txt', 'UPSTREAM-LICENSE.txt', 'plugin.json', 'ui/main.js']);
    assert.partialDeepStrictEqual(JSON.parse(stdout), { worker, sha256: sha(bytes) });
  }
  return { name, content: bytes.toString('base64'), worker };
}

async function install(page, data, name, tools = []) {
  const pkg = await packageExample(data, name);
  const install = await page.evaluate(async ({ name, content, worker, tools }) => {
    const admin = window.ferae.pluginAdmin();
    const bytes = Uint8Array.from(atob(content), c => c.charCodeAt(0));
    const file = new File([bytes], name + '.zip', { type: 'application/zip' });
    const pack = await admin.upload(file);
    const { pkg } = await admin.review(pack.id);
    if (pkg.name !== name || pkg.model.execution || pkg.model.domain.frontend !== 'ui/main.js' ||
        pkg.files.find(f => f.path === 'ui/main.js')?.sha256 !== worker ||
        pkg.model.domain.tools.map(tool => tool.name).join() !== tools.join()) {
      throw Error('Package and reviewed frontend do not match');
    }
    const staged = await admin.stage(pkg.id);
    if (staged.state !== 'staged') throw Error('Unexpected existing install');
    const ready = await admin.grant(staged.id, {
      version: staged.version, skills: [], domain: true, frontend: { sha256: worker, tools },
    });
    if (ready.state !== 'ready' || !ready.catalog_digest) throw Error('Unprepared frontend');
    return admin.enable(ready.id, ready.version, ready.catalog_digest, null);
  }, { ...pkg, tools });
  assert.equal(install.state, 'enabled');
  assert.ok(install.grant_revision > 0);
  return install;
}

async function projectFor(page, title) {
  const api = browserAPI(page);
  const { id } = await api('projects', 'POST', { title, visibility: 'private' }, 201);
  const sdk = browserProject(page, id);
  const files = async () => (await api('projects/' + id + '/artifacts')).items;
  async function head(kind, inputs, parent = null) {
    const selected = (await files()).filter(row => row.kind === kind);
    assert.equal(selected.length, 1);
    const version = await sdk.version(selected[0].head_id);
    assert.equal(version.kind, kind);
    assert.equal(version.project_id, id);
    assert.equal(version.parent_id, parent);
    assert.deepEqual(version.input_version_ids, inputs);
    return version;
  }
  async function read(version) {
    assert.deepEqual(await sdk.version(version.id), version);
    const bytes = Buffer.from(await sdk.download(version.id));
    assert.equal(sha(bytes), version.sha256);
    return bytes.toString();
  }
  async function titles(version) {
    return page.evaluate(text => Array.from(new DOMParser().parseFromString(text, 'image/svg+xml')
      .querySelectorAll('title'), node => node.textContent), await read(version));
  }
  return { id, api, files, head, read, titles };
}

async function open(page, project, installation, canWrite = true) {
  await page.evaluate(async ({ projectId, id, grantRevision, canWrite }) => {
    const { mountExtension } = await import('/extension.js');
    const client = window.ferae;
    const info = await client.capabilities({ projectId });
    if (info.project?.id !== projectId || info.project.can_write !== canWrite) throw Error('Project access changed');
    const element = document.createElement('iframe');
    element.title = 'Ferae extension';
    element.width = '1080';
    element.height = '940';
    element.setAttribute('sandbox', 'allow-scripts');
    document.querySelector('main').append(element);
    const view = window.view = { prompt: null, dirty: false, published: [] };
    const dispose = await mountExtension(client, element, {
      project: projectId, installationId: id, grantRevision, canWrite: info.project.can_write,
      onDirty: value => { view.dirty = value; },
      onClose: reason => { view.closed = reason; element.remove(); },
      onAccessChange: () => { view.changed = true; },
    }, prompt => { view.prompt = prompt; }, versionId => view.published.push(versionId));
    view.dispose = () => { dispose(); element.remove(); };
  }, { projectId: project.id, id: installation.id, grantRevision: installation.grant_revision, canWrite });
  const panel = page.locator('iframe[title="Ferae extension"]');
  const frame = panel.contentFrame();
  await expect(panel).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(panel).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(frame.getByRole('button').first()).toBeVisible();
  assert.equal(await panel.evaluate(node => node.contentDocument), null);
  const button = name => frame.getByRole('button', { name, exact: true });
  async function click(name) {
    const target = button(name);
    await expect(target).toBeEnabled();
    // After a small confirmation replaces a long form (and vice versa),
    // the iframe must report its size and the host must resize it. A button
    // can already have stable DOM bounds while still outside the last painted
    // hit-test region. Wait for the new viewport to paint before one real click.
    await expect.poll(() => target.evaluate(async node => {
      const fits = () => node.isConnected &&
        innerHeight === Math.max(120, Math.min(840, document.body.offsetHeight));
      if (!fits()) return false;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return fits();
    }), { message: 'Extension viewport ready for ' + name }).toBe(true);
    await target.click();
  }
  const status = frame.getByRole('status');
  async function pick(version) {
    await page.waitForFunction(() => window.view.prompt?.op === 'pick');
    await page.evaluate(async ({ project, version }) => {
      const prompt = window.view.prompt;
      const selected = await window.ferae.project(project).version(version.id);
      if (selected.sha256 !== version.sha256 || !prompt.accepts(selected.kind)) throw Error('Unreviewed pick');
      prompt.select(selected);
    }, { project: project.id, version });
  }
  async function review(expected, { reject = false, draft = false, contains } = {}) {
    await page.waitForFunction(() => window.view.prompt?.op === 'confirm');
    const prompt = await page.evaluate(() => {
      const { request, id, confirmDraft } = window.view.prompt;
      return { request, id, confirmDraft };
    });
    assert.partialDeepStrictEqual(prompt.request, expected);
    if (contains) assert.ok(prompt.request.text.includes(contains), 'Review the exact bytes before approving');
    if (draft) assert.equal(prompt.confirmDraft, true);
    await page.evaluate(({ id, reject, draft }) => {
      const choice = window.view.prompt;
      if (!choice || choice.id !== id) throw Error('Review changed');
      if (reject) choice.reject();
      else choice.confirm(draft);
    }, { id: prompt.id, reject, draft });
  }
  async function disable() {
    const state = await page.evaluate(({ id, version }) => window.ferae.pluginAdmin().disable(id, version), installation);
    assert.equal(state.state, 'disabled');
    await expect(panel).toHaveCount(0, { timeout: 10_000 });
    assert.ok(await page.evaluate(() => !!window.view.closed && !window.view.prompt));
  }
  async function dispose() {
    await page.evaluate(() => window.view.dispose());
    await expect(panel).toHaveCount(0);
  }
  return { frame, status, button, click, pick, review, disable, dispose };
}

const save = (kind, inputs = [], base_id = null) => ({ op: 'save', kind, base_id, input_version_ids: inputs });
const plot = csv => ({ op: 'run', kind: 'svg', tool: 'plot_csv', version: '1', environment: 'local',
  base_id: null, input_version_ids: [csv.id] });

async function budgetCase(page, data) {
  const project = await projectFor(page, 'Budget');
  const ui = await open(page, project, await install(page, data, 'isolated-budget'));
  const total = ui.frame.getByLabel('预算总额');
  const market = ui.frame.getByLabel('市场 (%)');
  await total.fill('0.01');
  await market.fill('26');
  await ui.click('保存预算 CSV');
  await expect(ui.status).toContainText('101.00%');
  assert.deepEqual(await project.files(), []);
  await market.fill('25');
  await ui.click('保存预算 CSV');
  await ui.review(save('csv'), { reject: true });
  await expect(ui.status).toHaveText('user_denied');
  assert.deepEqual(await project.files(), []);
  await ui.click('保存预算 CSV');
  await ui.review(save('csv'), { contains: 'Engineering,0.01,35.00' });
  await expect(ui.status).toHaveText(/^预算版本 /);
  const version = await project.head('csv', []);
  await total.fill('250.00');
  await ui.click('打开预算 CSV');
  await ui.click('继续编辑');
  await expect(total).toHaveValue('250.00');
  assert.equal(await page.evaluate(() => window.view.prompt), null);
  await ui.click('打开预算 CSV');
  await ui.click('放弃修改并打开版本');
  await ui.pick(version);
  await expect(total).toHaveValue('0.01');
  await ui.disable();
  assert.match(await project.read(version), /Engineering,0.01,35.00/);
}

async function scenarioCase(page, data) {
  const project = await projectFor(page, 'Scenarios');
  const ui = await open(page, project, await install(page, data, 'isolated-scenario'));
  const revenue = ui.frame.getByLabel('月初订阅收入（美元）');
  await revenue.fill('0');
  await ui.click('测算 12 个月');
  await expect(ui.status).toContainText('必须大于零');
  await revenue.fill('10000');
  await ui.frame.getByLabel('每月新增率 (%)').fill('2');
  await ui.click('测算 12 个月');
  await expect(ui.frame.getByRole('row').filter({ hasText: '120000.00' })).toHaveCount(2);
  await expect(ui.frame.getByRole('cell', { name: '-6000.00', exact: true })).toHaveCount(1);
  assert.deepEqual(await project.files(), []);
  await ui.click('保存参数版本');
  await ui.review(save('json'), { contains: '10000' });
  await expect(ui.status).toContainText('已保存参数');
  const original = await project.head('json', []);
  assert.partialDeepStrictEqual(JSON.parse(await project.read(original)).inputs, { startingMRR: 10000, monthlyGrowthRate: 2 });
  await revenue.fill('12500');
  await ui.click('导出预测 CSV');
  await expect(ui.status).toContainText('请先保存');
  assert.equal((await project.files()).length, 1);
  await ui.click('用版本替换参数');
  await ui.click('继续编辑');
  await expect(revenue).toHaveValue('12500');
  assert.equal(await page.evaluate(() => window.view.prompt), null);
  await ui.click('用版本替换参数');
  await ui.click('放弃修改并打开版本');
  await ui.pick(original);
  await expect(revenue).toHaveValue('10000');
  await ui.click('导出预测 CSV');
  await ui.review(save('csv', [original.id]), { contains: '12,10000.00,8000.00,-500.00,120000.00' });
  await expect(ui.status).toContainText('预测 CSV 版本');
  const csv = await project.head('csv', [original.id]);
  const lines = (await project.read(csv)).trim().split('\n');
  assert.equal(lines.length, 13);
  assert.equal(lines[0], 'month,mrr,gross_profit,net_profit,cumulative_revenue');
  assert.equal(lines.at(-1), '12,10000.00,8000.00,-500.00,120000.00');
  await revenue.fill('12500');
  await ui.click('保存参数版本');
  await ui.review(save('json', [], original.id), { contains: '12500' });
  await expect(ui.status).toContainText('已保存参数');
  const next = await project.head('json', [], original.id);
  await ui.disable();
  assert.equal(JSON.parse(await project.read(original)).inputs.startingMRR, 10000);
  assert.equal(JSON.parse(await project.read(next)).inputs.startingMRR, 12500);
  await project.read(csv);

  // The scenario worker had no plot grant. The user now explicitly chooses
  // its sealed CSV in the independent client, after the plugin is disabled.
  const group = await page.evaluate(async ({ project, csv }) => {
    const { reading } = await import('/examples.js');
    const { user } = await window.ferae.auth.me();
    const { result, lifetime } = await reading({
      activeUserId: user.id, project_id: project, csv_version_id: csv, requestKey: crypto.randomUUID(),
    });
    lifetime.abort();
    return result;
  }, { project: project.id, csv: csv.id });
  const chart = await project.head('svg', [csv.id]);
  assert.equal(group.tasks[0].result.version_id, chart.id);
  assert.deepEqual(await project.titles(chart), ['mrr / month',
    ...Array.from({ length: 12 }, (_, i) => (i + 1) + ' · 10000')]);
}

function sampleLabels(text, resistanceOhm) {
  const [header, ...rows] = text.trimEnd().split('\n');
  assert.equal(header, 'Hz,gain_dB,phase_deg');
  assert.equal(rows.length, 401);
  return rows.map((row, i) => {
    const values = row.split(',');
    assert.equal(values.length, 3);
    assert.ok(values.every(value => value.trim()));
    const [frequency, gain, phase] = values.map(Number);
    // The independent complex transfer function is H = 1 / (1 + jωRC).
    const expected = 20 * 10_000 ** (i / 400);
    const ratio = 2 * Math.PI * expected * resistanceOhm * 25e-9;
    assert.ok(Math.abs(frequency / expected - 1) < 1e-9);
    assert.ok(Math.abs(gain - 20 * Math.log10(1 / Math.hypot(1, ratio))) < 1e-9);
    assert.ok(Math.abs(phase - Math.atan2(-ratio, 1) * 180 / Math.PI) < 1e-9);
    return values[0] + ' · ' + gain;
  });
}

async function vueCase(page, data) {
  const project = await projectFor(page, 'RC');
  const ui = await open(page, project, await install(page, data, 'vue-rc-filter', ['plot_csv']));
  const target = ui.frame.getByLabel('目标频率 (Hz)');
  const capacitor = ui.frame.getByLabel('并联电容 (nF)');
  const resistor = ui.frame.getByLabel('串联电阻 (Ω)');
  await expect(ui.frame.getByRole('heading', { name: '一阶 RC 低通' })).toBeVisible();
  await expect(target).toHaveValue('1000');
  await expect(capacitor).toHaveValue('10');
  await expect(resistor).toHaveValue('15915.5');
  await target.fill('0');
  await ui.click('计算频响');
  await expect(ui.status).toContainText('目标频率 (Hz) 范围为');
  await expect(ui.frame.getByRole('table')).toHaveCount(0);
  const original = { targetHz: 2000, capacitanceNF: 25, resistanceOhm: 10000 };
  const tuned = { ...original, resistanceOhm: 1 / (2 * Math.PI * original.targetHz * 25e-9) };
  await target.fill(String(original.targetHz));
  await capacitor.fill(String(original.capacitanceNF));
  await resistor.fill(String(original.resistanceOhm));
  await ui.click('计算频响');
  await expect(ui.frame.getByText(/半功率频率 636\.6198 Hz/)).toBeVisible();
  await expect(ui.frame.getByRole('row')).toHaveCount(6);
  await expect(ui.button('导出频响 CSV')).toHaveCount(0);

  await ui.click('保存电路参数');
  assert.deepEqual(await project.files(), []);
  await ui.review(save('json'), { contains: '"resistanceOhm": 10000', reject: true });
  await expect(ui.status).toContainText('操作未完成');
  assert.deepEqual(await project.files(), []);
  async function saveCircuit(circuit, parent = null) {
    await ui.click('保存电路参数');
    await ui.review(save('json', [], parent), { contains: String(circuit.resistanceOhm), draft: true });
    await expect(ui.status).toHaveText('已保存电路参数。');
    const version = await project.head('json', [], parent);
    assert.deepEqual(JSON.parse(await project.read(version)), circuit);
    await expect(ui.frame.getByText('JSON · ' + version.id)).toBeVisible();
    return version;
  }
  const first = await saveCircuit(original);
  await resistor.fill(String(tuned.resistanceOhm));
  await ui.click('导出频响 CSV');
  await expect(ui.status).toContainText('参数已变化。请先保存电路参数。');
  assert.equal(await page.evaluate(() => window.view.prompt), null);
  await expect(ui.button('导出频响 CSV')).toHaveCount(0);
  await expect(ui.frame.getByText(/半功率频率 2000 Hz/)).toBeVisible();
  await expect(ui.frame.getByRole('row').nth(3).getByRole('cell')).toHaveText(['2000', '-3.0103', '-45']);
  assert.equal((await project.files()).length, 1);

  const second = await saveCircuit(tuned, first.id);
  assert.equal(second.artifact_id, first.artifact_id);
  await ui.click('导出频响 CSV');
  assert.equal((await project.files()).length, 1);
  await ui.review(save('csv', [second.id]), { contains: 'Hz,gain_dB,phase_deg' });
  await expect(ui.status).toHaveText('已导出 401 个采样点。');
  const csv = await project.head('csv', [second.id]);
  await expect(ui.frame.getByText('CSV · ' + csv.id)).toBeVisible();
  const labels = sampleLabels(await project.read(csv), tuned.resistanceOhm);

  await ui.click('生成增益图');
  assert.deepEqual((await project.api('projects/' + project.id + '/runs')).items, []);
  await ui.review(plot(csv));
  await expect(ui.status).toHaveText(/^SVG · /, { timeout: 30_000 });
  const svg = await project.head('svg', [csv.id]);
  await expect(ui.status).toHaveText('SVG · ' + svg.id);
  const chart = ui.frame.getByRole('img', { name: '理想增益与频率' });
  await expect.poll(() => chart.evaluate(el => el.naturalWidth)).toBeGreaterThan(0);
  assert.partialDeepStrictEqual(await project.api('runs/' + svg.run_id), {
    status: 'succeeded', tool_calls: 1, result: { version_id: svg.id },
    input: { tool: 'plot_csv', version: '1', environment: 'local', input_version_ids: [csv.id] },
  });
  assert.deepEqual(await project.titles(svg), ['gain_dB / Hz', ...labels]);
  await ui.disable();
  assert.equal((await project.files()).length, 3);
  for (const version of [first, second, csv, svg]) await project.read(version);
}

async function cliStudioCase(page, data) {
  const project = await projectFor(page, 'CLI studio');
  const installRow = await install(page, data, 'cli-notes');
  let ui = await open(page, project, installRow);
  async function publish(text, parent) {
    await ui.frame.getByRole('textbox').fill(text);
    await ui.click('保存 Markdown');
    await ui.review({ ...save('markdown', [], parent), text });
    await page.waitForFunction(base => window.view.published.some(id => id !== base), parent);
    const saved = await project.head('markdown', [], parent);
    await expect(ui.status).toHaveText('已发布版本 ' + saved.id);
    assert.equal(await project.read(saved), text);
    return saved;
  }
  const first = '# 观察记录\n\n首轮测量为 42 ms。';
  const second = first + '\n\n复测为 **41 ms**。';
  const original = await publish(first, null);
  const revised = await publish(second, original.id);
  assert.notEqual(revised.id, original.id);
  await ui.dispose();
  ui = await open(page, project, installRow);
  await expect(ui.frame.getByRole('textbox')).toHaveValue('');
  await ui.click('打开 Markdown 版本');
  await ui.pick(original);
  await expect(ui.status).toHaveText('已打开 ' + original.id);
  await expect(ui.frame.getByRole('textbox')).toHaveValue(first);
  const removed = await page.evaluate(({ id, version }) => window.ferae.pluginAdmin().remove(id, version), installRow);
  assert.equal(removed.state, 'removed');
  await expect(page.locator('iframe')).toHaveCount(0, { timeout: 10_000 });
  const gone = await project.api('projects/' + project.id + '/plugins/' + installRow.id + '/frontend', 'GET', undefined, 404);
  assert.equal(gone.error.code, 'plugin_not_found');
  assert.equal(await project.read(original), first);
  assert.equal(await project.read(revised), second);
}

async function studioCase(account, data) {
  const { page, browser, connection } = account;
  const project = await projectFor(page, 'CSV to Markdown');
  const charts = await install(page, data, 'isolated-csv', ['plot_csv']);
  const writing = await install(page, data, 'isolated-writing');
  const chartStudio = await open(page, project, charts);
  const dataText = 'day,count\nA,12\nB,18\nC,24';
  await chartStudio.frame.getByLabel('CSV', { exact: true }).fill(dataText);
  await chartStudio.click('生成 SVG');
  await chartStudio.review({ ...save('csv'), text: dataText }, { reject: true });
  await expect(chartStudio.status).toHaveText('user_denied');
  await expect(chartStudio.frame.getByRole('textbox')).toHaveValue(dataText);
  assert.deepEqual(await project.files(), []);
  assert.equal(await page.evaluate(() => window.view.dirty), true);
  await chartStudio.click('生成 SVG');
  await chartStudio.review({ ...save('csv'), text: dataText });
  await page.waitForFunction(() => window.view.prompt?.op === 'confirm');
  const csv = await project.head('csv', []);
  await chartStudio.review(plot(csv));
  await expect(chartStudio.status).toHaveText(/^SVG 版本 /, { timeout: 30_000 });
  const chart = await project.head('svg', [csv.id]);
  assert.deepEqual(await project.titles(chart), ['count / day', 'A · 12', 'B · 18', 'C · 24']);
  await expect(chartStudio.frame.getByRole('img')).toBeVisible();
  assert.equal(await page.evaluate(() => window.view.dirty), false);
  await chartStudio.dispose();

  const editor = await open(page, project, writing);
  const text = '第一轮研究记录';
  await editor.frame.getByRole('textbox').fill(text);
  await editor.click('引用 SVG 版本');
  await editor.pick(chart);
  await expect(editor.frame.getByRole('img')).toBeVisible();
  const expected = text + '\n\nSVG · ' + chart.artifact_id + ' · ' + chart.id + '\n';
  await editor.click('保存 Markdown');
  await editor.review({ ...save('markdown', [chart.id]), text: expected }, { draft: true });
  await expect(editor.status).toHaveText(/^已发布版本 /);
  const note = await project.head('markdown', [chart.id]);
  assert.equal(await project.read(note), expected);
  assert.equal(await page.evaluate(() => window.view.dirty), false);
  await editor.click('移除 SVG 引用');
  await expect(editor.status).toHaveText('已移除引用，保存后生效。');
  assert.equal(await page.evaluate(() => window.view.dirty), true);
  await editor.click('打开 Markdown 版本');
  await editor.click('继续编辑');
  await expect(editor.frame.getByRole('textbox')).toHaveValue(text);
  await editor.click('保存 Markdown');
  await editor.review({ ...save('markdown', [], note.id), text }, { reject: true });
  await expect(editor.status).toHaveText('user_denied');
  assert.equal(await page.evaluate(() => window.view.dirty), true);
  assert.equal((await project.head('markdown', [chart.id])).id, note.id);
  await editor.dispose();

  await withWorkspaceMember(browser, page, connection, async (member, user_id) => {
    const path = 'projects/' + project.id + '/members';
    const grant = role => project.api(path, 'POST', { user_id, role });
    const removed = async () => {
      await expect(member.locator('iframe')).toHaveCount(0, { timeout: 10_000 });
      assert.ok(await member.evaluate(() => window.view.changed && !window.view.prompt && !!window.view.closed));
    };
    await grant('editor');
    const pending = await open(member, project, writing);
    await pending.frame.getByRole('textbox').fill('编辑权限变化前的草稿');
    await pending.click('保存 Markdown');
    await member.waitForFunction(() => window.view.prompt?.request?.text === '编辑权限变化前的草稿');
    await grant('viewer');
    await removed();

    const reader = await open(member, project, writing, false);
    await expect(reader.frame.getByRole('textbox')).toBeDisabled();
    await reader.click('打开 Markdown 版本');
    await reader.pick(note);
    await expect(reader.frame.getByRole('textbox')).toHaveValue(text);
    await expect(reader.button('保存 Markdown')).toBeDisabled();
    await grant('editor');
    await removed();

    const reopened = await open(member, project, writing);
    await reopened.click('打开 Markdown 版本');
    await reopened.pick(note);
    await expect(reopened.frame.getByRole('textbox')).toHaveValue(text);
    await expect(reopened.button('保存 Markdown')).toBeDisabled();
    await reopened.click('重新确认原图');
    await reopened.pick(chart);
    await expect(reopened.frame.getByRole('img')).toBeVisible();
    assert.equal(await member.evaluate(() => window.view.dirty), false);
    await reopened.click('移除 SVG 引用');
    await expect(reopened.status).toHaveText('已移除引用，保存后生效。');
    assert.equal(await member.evaluate(() => window.view.dirty), true);
    await reopened.frame.getByRole('textbox').fill('未批准的提交');
    await reopened.click('保存 Markdown');
    await member.waitForFunction(() => window.view.prompt?.request?.text === '未批准的提交');
    await project.api(path + '/' + user_id, 'DELETE');
    await removed();
    for (const id of [note.id, chart.id]) {
      await browserAPI(member)('artifact-versions/' + id, 'GET', undefined, 404);
    }
  });
  assert.equal((await project.head('markdown', [chart.id])).id, note.id);
  const reopened = await open(page, project, writing);
  await reopened.click('打开 Markdown 版本');
  await reopened.pick(note);
  await expect(reopened.button('保存 Markdown')).toBeDisabled();
  await reopened.click('重新确认原图');
  await reopened.pick(chart);
  await expect(reopened.frame.getByRole('img')).toBeVisible();
  await reopened.disable();
  const final = await open(page, project, charts);
  await final.click('打开 CSV 版本');
  await final.pick(csv);
  await expect(final.frame.getByRole('textbox')).toHaveValue(dataText);
  await final.disable();
  assert.equal(await project.read(note), expected);
  assert.equal(await project.read(csv), dataText);
  await project.read(chart);
}

test('Ferae isolated frontends over a real API', { timeout: 300_000 }, async t => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { database, data } = await isolate(cleanup);
  const client = await clientOrigin(cleanup, await hostBundle());
  const origin = 'http://localhost:' + await availablePort();
  const bootstrap = randomBytes(32).toString('base64url');
  await startSource({
    PUBLIC_ORIGIN: origin, HOST: '127.0.0.1', PORT: new URL(origin).port,
    FERAE_CLIENT_ORIGINS: client, WEBAUTHN_RP_ID: 'localhost', DATABASE_URL: database.href, DATA_DIR: data,
    MASTER_KEY: randomBytes(32).toString('base64'), BOOTSTRAP_TOKEN: bootstrap, RUN_WORKER: 'true',
    PLUGINS_ENABLED: 'true', FERAE_AGENT_CONCURRENCY: '2',
  }, cleanup);
  const account = await browserOwner(cleanup, { origin, client, bootstrap });
  const { page } = account;
  await page.setViewportSize({ width: 1340, height: 1150 });
  t.afterEach(async () => page.evaluate(() => window.view?.dispose?.()));
  await t.test('CSV, chart, writing, citation drafts and live permission changes', () => studioCase(account, data));
  await t.test('CLI-generated starter, edits and removal with retained history', () => cliStudioCase(page, data));
  await t.test('Scenario Modeler, prior assumptions and plot after disabling', () => scenarioCase(page, data));
  await t.test('Vue RC, revised circuit, 401 measurements and plotted labels', () => vueCase(page, data));
  await t.test('Budget Allocator, exact cents, explicit refusal and reopening', () => budgetCase(page, data));
});
