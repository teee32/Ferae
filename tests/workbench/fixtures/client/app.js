const $ = (id) => document.getElementById(id);
const show = (id, on) => ($(id).hidden = !on);
const label = (id, value) => ($(id).textContent = value);
const add = (parent, tag, text, cls = '') => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  parent.append(node);
  return node;
};
const button = (parent, title, fn, cls = '') => {
  const node = add(parent, 'button', title, cls);
  node.onclick = () => guard(fn);
  return node;
};
const bind = (id, fn) => ($(id).onclick = () => guard(fn));
function options(id, items, selected) {
  $(id).replaceChildren(...items.map((item) => new Option(item.title, item.id, false, item.id === selected)));
}
const panels = { circuit: '电路', writing: '手稿', environment: '环境', files: '文件' };
const primary = { circuit: 'circuit.json', writing: 'chapter.md', environment: 'environment.json' };
const origins = { proposal: '候选', restore: '恢复', user: '手动', tool: '工具', accepted: '采纳' };
const states = {
  succeeded: '完成',
  waiting: '待选择',
  failed: '运行失败',
  cancelled: '已取消',
  interrupted: '已中断',
  running: '运行中',
  queued: '排队中',
};
const grades = { pending: '待验证', human: '人工判断', passed: '验证通过', failed: '验证未通过' };
const errors = {
  unauthorized: '令牌无效',
  invalid_utf8: '请使用 UTF-8 编码的文本文件。',
  invalid_model_output: '模型未给出可用的回答，已保留原稿。',
  validation_failed: '结果未通过验证，请复核输入和验证条件。',
  plan_changed: '工具或模型已更新，请新建任务。',
  explicit_input_required: '输出位置有手动修改。请先选定输入版本。',
  empty_manuscript: '请先填写并保存所需的正文或人物卡。',
  invalid_continuation: '模型回显了原文或连续重复，已保留手稿。请调整要求或模型。',
  duplicate_endings: '模型两次给出了相同的结尾，未创建候选。',
  restore_required: '所选输入不是当前版。如需从旧稿继续，请先恢复该版。',
  budget_exhausted: '任务已用完预算。请另开任务或调整预算。',
  model_failed: '模型请求失败，未使用替代内容。',
  program_unavailable: '目标环境未安装所需程序。',
  version_conflict: '文件有新版本。请先复制当前修改，再刷新比对。',
  edit_blocked: '修改涉及受保护的内容，已保留原版。请重新检查编辑保护。',
  owner_required: '只有工作区所有者可以设置和解除保护。',
  already_protected: '该对象已受保护。',
  review_required: '请在待选择的任务中审阅并采纳候选。',
  incomplete_sweep: '模拟器没有返回完整的 401 点扫频数据，未发布结果。',
  invalid_sweep: '模拟器的频率或增益数据异常，未发布结果。',
  no_crossing: '当前扫频范围没有半功率点，请检查电路参数或重选电阻。',
  invalid_circuit: '请检查频率、电阻与电容的数值范围。',
  invalid_manifest: '清单格式错误，请使用建议中的工具与验证方式。',
  lowpass_frequency_required: '请提供包含 Hz 或 kHz 的低通规格。',
  input_required: '需要先保存输入文件。',
  not_found: '当前账号无法访问该工作区或文件。',
  execution_failed: '执行失败，请检查环境与输入。',
  extension_unavailable: '此扩展当前不可用。',
};
let token,
  root,
  state,
  catalog,
  panel,
  session,
  dirty = false,
  locked = false,
  active = null,
  plotURL;
const template = (name) => catalog.templates.find((t) => t.name === name);
const version = (id) => state.revisions.find((r) => r.id === id);
function fail(e) {
  const place = $('version').open ? 'versionError' : 'error';
  label(place, errors[e.message] || e.message);
  show(place, true);
}
async function guard(fn) {
  if (locked) return;
  locked = true;
  show('error', false);
  show('versionError', false);
  document.querySelector('main').inert = true;
  try {
    await fn();
  } catch (e) {
    fail(e);
  } finally {
    locked = false;
    document.querySelector('main').inert = false;
  }
}
async function request(path, body) {
  const response = await fetch('/api/v1' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: JSON.stringify(body),
    redirect: 'error',
  });
  if (!response.ok) {
    const code = (await response.json()).error || response.statusText;
    if (
      root &&
      (response.status === 401 ||
        (response.status === 404 && path.startsWith(root + '/')) ||
        (response.status === 404 && path === root))
    ) {
      // Never leave the last authorized snapshot or version dialog on screen
      // after losing a grant, even if the browser has already rendered it.
      dirty = false;
      token = state = root = null;
      if (plotURL) URL.revokeObjectURL(plotURL);
      document.querySelector('main').hidden = true;
      $('version').close();
      show('account', false);
      document.querySelectorAll('input, textarea').forEach((field) => {
        field.value = '';
      });
      location.reload();
    }
    throw new Error(code);
  }
  return response;
}
async function api(path, body) {
  return (await request(path, body)).json();
}
const bytes = (id) => request(root + '/versions/' + id + '/content');
const text = async (id) => (id ? (await bytes(id)).text() : '');
const current = (name) => text(state.heads[name]);
const short = (id) => id.slice(0, 8);
function clean() {
  if (dirty) throw new Error('有未保存的修改。请先保存，或刷新并放弃修改。');
}
function edited() {
  dirty = true;
  label('status', '有未保存的修改');
}
window.addEventListener('beforeunload', (e) => {
  if (dirty) {
    e.preventDefault();
    e.returnValue = true;
  }
});
async function download(id) {
  const file = version(id);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await (await bytes(id)).blob());
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
async function diff(parent, id, base) {
  if (!base) {
    parent.textContent = await text(id);
    return;
  }
  const { lines } = await api(root + '/versions/' + base + '/diff/' + id);
  if (!lines) {
    parent.textContent = '无行级差异预览，可下载两个版本进行比对。';
    return;
  }
  for (const part of lines) {
    if (part.added || part.removed) add(parent, part.added ? 'ins' : 'del', part.value);
    else add(parent, 'span', part.value.length > 400 ? '…' + part.value.slice(-400) : part.value);
  }
}
function clearChart() {
  const image = $('historyChart');
  if (image.hasAttribute('src')) URL.revokeObjectURL(image.src);
  image.removeAttribute('src');
  image.hidden = true;
}
$('version').addEventListener('close', clearChart);
async function protections(id) {
  const panel = $('protections');
  panel.replaceChildren();
  const { objects, boundaries } = await api(root + '/versions/' + id + '/edit-context');
  const content = objects.some(o => o.kind === 'paragraph' || o.kind === 'chapter')
    ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await (await bytes(id)).arrayBuffer()) : '';
  const describe = (item, range) => {
    if (item.kind === 'file') return '整个文件';
    if (item.kind === 'field') return '字段 · ' + item.object_id;
    if (!range) return '需要重新确认位置';
    const title = item.kind === 'chapter' ? '章节' : '段落';
    return title + ' · ' + content.slice(range.start, Math.min(range.end, range.start + 60));
  };
  const change = async (path, data) => {
    await api(root + '/edit-boundaries' + path, data);
    await protections(id);
    await review();
  };
  add(panel, 'p', '工作区所有者可以限制 Agent 和工具的修改。手动保存仍可用。');
  const row = add(panel, 'div', undefined, 'row');
  const select = add(row, 'select');
  select.setAttribute('aria-label', '保护对象');
  const key = item => item.kind + ':' + item.object_id;
  const counts = new Map();
  for (const item of objects) counts.set(key(item), (counts.get(key(item)) || 0) + 1);
  const protectedKeys = new Set(boundaries.filter(b => !b.job_id).map(key));
  select.add(new Option('选择保护对象', ''));
  for (const [i, item] of objects.entries()) {
    const option = new Option(describe(item, item), String(i));
    option.disabled = counts.get(key(item)) !== 1 || protectedKeys.has(key(item));
    select.add(option);
  }
  const protect = button(row, '保护所选对象', () => {
    const { kind, object_id } = objects[select.value];
    return change('', { revision_id: id, kind, object_id });
  });
  protect.disabled = true;
  select.onchange = () => { protect.disabled = !select.value; };
  for (const rule of boundaries) {
    const line = add(panel, 'div', undefined, 'revision');
    const scope = rule.job_id ? '任务 ' + short(rule.job_id) : '已保护';
    const where = rule.status === 'protected' ? describe(rule, rule.locations[0]) : '位置需要确认';
    add(line, 'span', scope + ' · ' + where);
    button(line, '解除保护', () => change('/' + rule.id + '/remove', {}));
  }
}
async function inspect(id) {
  clearChart();
  $('protections').replaceChildren();
  const r = version(id);
  label('fileName', r.name + ' · ' + short(id));
  label(
    'meta',
    origins[r.origin] +
      ' · ' +
      new Date(r.created).toLocaleString() +
      ' · ' +
      r.size +
      ' B · SHA-256 ' +
      r.hash,
  );
  const actions = $('actions');
  actions.replaceChildren();
  // Display the original plot by its own version, even when the solver
  // is unavailable. Never inject document markup into the page.
  const chart =
    r.name === 'bode.svg' &&
    r.media === 'image/svg+xml' &&
    state.tasks.some(
      (task) =>
        task.id === r.task &&
        task.steps.some((step) => step.tool === 'simulate_rc' && step.outputs.includes(id)),
    );
  if (chart) {
    label('content', '');
    $('historyChart').src = URL.createObjectURL(new Blob([await text(id)], { type: r.media }));
    show('historyChart', true);
  } else {
    label(
      'content',
      /^(text\/|application\/(json|javascript))/.test(r.media)
        ? await text(id)
        : '二进制或图像文件，请下载查看。',
    );
  }
  button(actions, '下载此版', () => download(id));
  if (id === state.heads[r.name]) button(actions, '管理 Agent 编辑保护', () => protections(id));
  if (r.parent && !chart)
    button(actions, '与上一版比较', async () => {
      label('content', '');
      await diff($('content'), id, r.parent);
    });
  if (id !== state.heads[r.name] && r.origin !== 'proposal')
    button(actions, '恢复为新版', async () => {
      clean();
      if (!confirm('保留当前历史，并从所选版本创建新的当前版？')) return;
      await api(root + '/versions/' + id + '/restore', { base: state.heads[r.name] ?? null });
      $('version').close();
      await refresh();
    });
  for (const source of r.sources) button(actions, '输入 ' + short(source), () => inspect(source));
  if (!$('version').open) $('version').showModal();
}
bind('close', () => $('version').close());
function history() {
  const name = $('historyFile').value;
  $('history').replaceChildren();
  for (const rev of state.revisions.filter((r) => r.name === name)) {
    const row = add($('history'), 'div', undefined, 'revision');
    add(row, 'span', (rev.id === state.heads[name] ? '当前 · ' : '') + origins[rev.origin]);
    button(row, short(rev.id), () => inspect(rev.id));
  }
}
$('historyFile').onchange = history;
function trace() {
  $('runs').replaceChildren();
  const tasks = state.tasks.filter((t) => t.session === session);
  for (const t of tasks.slice(0, 5)) {
    const row = add($('runs'), 'div', undefined, 'job');
    add(row, 'strong', states[t.status] + ' · ' + t.template);
    if (t.reason) add(row, 'p', errors[t.reason] || t.reason);
    for (const step of t.steps) {
      add(row, 'p', grades[step.validation] + ' · ' + step.summary);
      const links = add(row, 'div', undefined, 'row');
      for (const id of step.inputs) button(links, '读取 ' + short(id), () => inspect(id));
      for (const id of step.outputs) button(links, version(id).name + ' · ' + short(id), () => inspect(id));
    }
    if (['failed', 'cancelled', 'interrupted'].includes(t.status) && template(t.template))
      button(row, '从断点继续', async () => {
        clean();
        if (confirm('保留已完成步骤，重试未完成的步骤？如果外部操作已经执行，重试可能重复该操作。'))
          await follow(await api(root + '/tasks/' + t.id + '/resume', { confirmRetry: true }));
      });
    if (['queued', 'running'].includes(t.status))
      button(row, '取消任务', async () => {
        clean();
        await api(root + '/tasks/' + t.id + '/cancel', {});
        await refresh();
      });
  }
  if (!tasks.length) add($('runs'), 'p', '本会话还没有任务。');
}
async function review() {
  $('review').replaceChildren();
  const tasks = state.tasks.filter((t) => t.status === 'waiting' && t.session === session);
  for (const t of tasks) {
    const ids = t.steps
      .flatMap((s) => s.outputs)
      .filter((id) => version(id).origin === 'proposal' && version(id).name === primary[panel]);
    if (!ids.length) continue;
    const box = add($('review'), 'div', undefined, 'card');
    add(box, 'small', '人工判断 · ' + short(t.id));
    add(box, 'h2', t.answer);
    const choose = async (choice, groups) => {
      clean();
      await api(root + '/tasks/' + t.id + '/review', { choice, groups });
      await refresh();
      label('status', choice ? '已采纳，原版留在版本历史中。' : '已拒绝，原文保持不变。');
    };
    const choices = add(box, 'div', undefined, 'alternatives');
    for (const [n, id] of ids.entries()) {
      const r = version(id);
      const stale =
        (state.heads[r.name] ?? null) !== r.parent ||
        (t.pins[r.name] && t.pins[r.name] !== r.parent) ||
        r.sources.some((source) => {
          const name = version(source).name;
          return state.heads[name] !== t.expected[name];
        });
      const choice = add(choices, 'div', undefined, 'candidate');
      const title = add(choice, 'strong', '候选 ' + (n + 1) + ' · ' + short(id));
      title.id = 'option-' + id;
      choice.setAttribute('role', 'group');
      choice.setAttribute('aria-labelledby', title.id);
      await diff(add(choice, 'pre', undefined, panel === 'writing' ? 'prose' : ''), id, r.parent);
      const scope = !stale && r.parent && r.size <= 2097152 && version(r.parent).size <= 2097152
        ? await api(root + '/versions/' + id + '/edit-diff') : null;
      const blocked = scope?.groups.some(group => group.conflicts.length);
      if (stale || scope?.stale) add(choice, 'p', '输入版本已变化，请使用当前文件重新生成。');
      else if (blocked) add(choice, 'p', '候选涉及受保护或无法定位的内容，无法整份采纳。');
      if (scope && !scope.stale && scope.groups.length > 1) {
        const selected = new Set();
        for (const group of scope.groups) {
          const line = add(choice, 'label', undefined, 'groupChoice');
          const select = add(line, 'input');
          select.type = 'checkbox';
          select.disabled = Boolean(group.conflicts.length);
          add(line, 'span', (select.disabled ? '受限 · ' : '') + group.replacement.slice(0, 80));
          select.onchange = () => {
            if (select.checked) selected.add(group.id);
            else selected.delete(group.id);
            apply.disabled = !selected.size;
          };
        }
        const apply = button(choice, '采纳所选段落', async () => {
          try {
            await choose(id, [...selected]);
          } catch (error) {
            if (selected.size < scope.groups.length && error.message === 'validation_failed')
              throw new Error('仅采纳所选段落会改变已验证的内容。请审阅完整候选，或重新生成只包含所需修改的候选。');
            throw error;
          }
        });
        apply.disabled = true;
      }
      const adopt = button(choice, '采纳候选 ' + (n + 1), () => choose(id), 'primary');
      adopt.disabled = Boolean(stale || scope?.stale || blocked);
    }
    button(box, '全部拒绝', () => choose(null));
  }
}
function schematic() {
  label('cLabel', 'C ' + $('capacitanceNF').value + ' nF');
  label('rLabel', 'R ' + $('resistanceOhm').value + ' Ω');
}
async function render() {
  for (const key of Object.keys(panels)) show(key, key === panel);
  document
    .querySelectorAll('nav button')
    .forEach((b) => b.classList.toggle('selected', b.textContent === panels[panel]));
  const h = state.heads;
  if (panel === 'circuit') {
    show('schematic', h['circuit.json']);
    if (h['circuit.json']) {
      const c = JSON.parse(await current('circuit.json'));
      for (const key of ['targetHz', 'resistanceOhm', 'capacitanceNF']) $(key).value = c[key];
      schematic();
      const report = version(h['verification.json']);
      const chart = version(h['bode.svg']);
      const fresh =
        report?.origin === 'tool' &&
        chart?.task === report.task &&
        chart?.origin === 'tool' &&
        report.sources.includes(h['circuit.json']);
      show('response', fresh);
      label(
        'solver',
        !template('simulate')
          ? '当前环境未发现 ngspice。'
          : fresh
            ? ''
            : report
              ? '电路已修改，旧结果可在文件历史中查看。请重新仿真。'
              : '保存参数后可进行仿真。',
      );
      if (fresh) {
        const v = JSON.parse(await text(report.id));
        label(
          'measurement',
          `实测 ${v.measuredHz.toFixed(3)} Hz · 偏差 ${v.errorPercent.toFixed(4)}% · ${v.samples} 个采样点 · ${v.errorPercent <= v.tolerancePercent ? '通过' : '未通过'} ±1% 验证`,
        );
        if (plotURL) URL.revokeObjectURL(plotURL);
        plotURL = URL.createObjectURL(new Blob([await text(chart.id)], { type: 'image/svg+xml' }));
        $('bode').src = plotURL;
        $('exports').replaceChildren();
        for (const file of state.revisions.filter(
          (r) => r.task === report.task && r.sources.includes(h['circuit.json']),
        ))
          button($('exports'), file.name, () => download(file.id));
      }
    }
  } else if (panel === 'writing') {
    $('body').value = await current('chapter.md');
    $('cast').value = await current('characters.md');
    show('exportWriting', h['chapter.md']);
    label(
      'model',
      catalog.provider
        ? '模型 ' + catalog.provider + ' · 请求会发送已保存的正文、人物卡和作者要求。'
        : '未连接模型。离线练习使用固定结构，将最后一句嵌入两个收尾样稿。',
    );
  } else if (panel === 'environment') {
    $('manifest').value =
      (await current('environment.json')) ||
      JSON.stringify({ format: 1, tools: [{ tool: 'node', verify: 'version' }] }, null, 2);
    show('exportEnvironment', h['environment.json']);
    const lock = version(h['environment.lock.json']);
    show(
      'exportLock',
      lock?.origin === 'tool' &&
        lock.task === version(h['checks.json'])?.task &&
        lock.sources.includes(h['environment.json']),
    );
    label(
      'checks',
      version(h['checks.json'])?.sources.includes(h['environment.json']) ? await current('checks.json') : '',
    );
  } else {
    $('library').replaceChildren();
    for (const [name, id] of Object.entries(h)) {
      const row = add($('library'), 'div', undefined, 'row file');
      add(row, 'strong', name);
      button(row, '查看 ' + short(id), () => inspect(id));
      button(row, '下载', () => download(id));
    }
    show('syntax', template('syntax') && h['main.mjs']);
  }
  const names = [...new Set(state.revisions.map((r) => r.name))];
  options(
    'historyFile',
    names.map((id) => ({ id, title: id })),
    primary[panel] || $('historyFile').value,
  );
  show('historyFile', names.length);
  history();
  trace();
  await review();
}
async function refresh() {
  state = await api(root);
  if (!state.sessions.some((s) => s.id === session)) session = state.sessions.at(-1)?.id;
  if (!session) {
    const s = await api(root + '/sessions', { title: '初始会话' });
    session = s.id;
    state.sessions.push(s);
  }
  options('session', state.sessions, session);
  await render();
  dirty = false;
  label('status', '');
}
async function openSpace(id) {
  root = '/workspaces/' + id;
  session = null;
  await refresh();
}
async function spaces(selected) {
  let list = await api('/workspaces');
  if (!list.length) list = [await api('/workspaces', { title: '我的工作区' })];
  options('space', list, selected);
  await openSpace($('space').value);
}
$('login').onsubmit = (e) => {
  e.preventDefault();
  guard(async () => {
    token = $('token').value.trim();
    $('token').value = '';
    catalog = await api('/catalog');
    const available = {
      circuit: template('design'),
      writing: template('outline'),
      environment: template('configure'),
      files: true,
    };
    document.querySelector('nav').replaceChildren();
    for (const [key, name] of Object.entries(panels)) {
      if (available[key])
        button(document.querySelector('nav'), name, async () => {
          clean();
          panel = key;
          await render();
        });
    }
    panel = Object.keys(available).find((k) => available[k]);
    for (const id of ['design', 'retune', 'simulate', 'draft', 'endings', 'outline', 'verify', 'configure'])
      show(id, template(id));
    await spaces();
    show('login', false);
    show('account', true);
    document.querySelector('main').hidden = false;
  });
};
$('space').onchange = () =>
  guard(async () => {
    const id = $('space').value;
    $('space').value = root.split('/').at(-1);
    clean();
    $('space').value = id;
    await openSpace(id);
  });
$('session').onchange = () =>
  guard(async () => {
    const id = $('session').value;
    $('session').value = session;
    clean();
    session = id;
    await refresh();
  });
bind('exit', () => location.reload());
bind('newSpace', async () => {
  clean();
  const title = prompt('工作区名称')?.trim();
  if (title) await spaces((await api('/workspaces', { title })).id);
});
bind('newSession', async () => {
  clean();
  const title = prompt('会话名称')?.trim();
  if (title) {
    session = (await api(root + '/sessions', { title })).id;
    await refresh();
  }
});
bind('refresh', async () => {
  if (!dirty || confirm('放弃还未保存的修改并刷新？')) await refresh();
});
async function save(name, media, content, encoding = 'utf8') {
  return api(root + '/versions', { name, media, content, encoding, base: state.heads[name] ?? null });
}
const fields = ['targetHz', 'resistanceOhm', 'capacitanceNF'];
for (const id of fields)
  $(id).oninput = () => {
    edited();
    schematic();
    show('response', false);
  };
for (const id of ['cast', 'body', 'manifest']) $(id).oninput = edited;
bind('saveCircuit', async () => {
  await save(
    'circuit.json',
    'application/json',
    JSON.stringify(Object.fromEntries(fields.map((f) => [f, Number($(f).value)])), null, 2) + '\n',
  );
  await refresh();
});
bind('saveWriting', async () => {
  for (const [name, id] of [
    ['characters.md', 'cast'],
    ['chapter.md', 'body'],
  ]) {
    if ($(id).value !== (await current(name))) {
      const file = await save(name, 'text/markdown', $(id).value);
      state.heads[name] = file.id;
    }
  }
  await refresh();
});
bind('saveEnvironment', async () => {
  await save('environment.json', 'application/json', $('manifest').value);
  await refresh();
});
bind('exportLock', () => download(state.heads['environment.lock.json']));
bind('exportEnvironment', () => download(state.heads['environment.json']));
bind('exportWriting', () => download(state.heads['chapter.md']));
for (const [input, output] of [
  ['importWriting', 'body'],
  ['importEnvironment', 'manifest'],
]) {
  $(input).onchange = () =>
    guard(async () => {
      const file = $(input).files[0];
      if (!file) return;
      $(input).value = '';
      if (file.size > 8388608) throw new Error('单文件上限 8 MiB');
      const data = await file.arrayBuffer();
      let value;
      try {
        value = new TextDecoder('utf-8', { fatal: true }).decode(data);
      } catch {
        throw new Error('invalid_utf8');
      }
      if (dirty && !confirm('导入文件会替换编辑区内的未保存内容。继续导入？')) return;
      $(output).value = value;
      edited();
    });
}
$('upload').onchange = () =>
  guard(async () => {
    const file = $('upload').files[0];
    if (!file) return;
    if (file.size > 8388608) throw new Error('单文件上限 8 MiB');
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    await save(file.name, file.type || 'application/octet-stream', data, 'base64');
    $('upload').value = '';
    await refresh();
  });
async function observe(id) {
  const response = await request(root + '/tasks/' + id + '/events');
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const parts = (pending + chunk).split('\n\n');
    pending = parts.pop();
    for (const part of parts) {
      const line = part.split('\n').find((s) => s.startsWith('data: '));
      if (!line) continue;
      const { kind, detail } = JSON.parse(line.slice(6));
      label(
        'status',
        (states[kind] ||
          {
            resumed: '正在从断点继续',
            model_started: '模型生成中',
            model_finished: '模型已返回',
            step: '步骤完成',
            tool_started: '调用工具',
            input_read: '已读取',
            execution_started: '正在提交',
            execution_submitted: '执行端已接收',
            execution_finished: '执行完成',
          }[kind] ||
          '任务进度更新') +
          ' ' +
          (detail.version ? short(detail.version) : detail.tool || detail.program || ''),
      );
    }
  }
}
async function run(name, goal, files = []) {
  clean();
  const t = template(name);
  const inputs = files.map((f) => state.heads[f]).filter(Boolean);
  const previous = state.tasks.find(
    (task) =>
      task.session === session && task.steps.some((step) => step.outputs.some((id) => inputs.includes(id))),
  );
  const task = await api(root + '/tasks' + (previous ? '/' + previous.id + '/continue' : ''), {
    session,
    goal,
    template: name,
    tools: t.tools,
    inputs,
  });
  await follow(task);
}
async function follow(task) {
  active = task.id;
  show('cancel', true);
  // Keep cancellation reachable while the editor is locked.
  document.querySelector('main').inert = false;
  document.querySelector('section').inert = true;
  $('account').inert = true;
  document.querySelector('.top').inert = true;
  try {
    await observe(active);
    await refresh();
    const done = state.tasks.find((x) => x.id === active);
    label('status', states[done.status] + (done.reason ? ' · ' + (errors[done.reason] || done.reason) : ''));
    if (done.status === 'waiting') $('review').scrollIntoView({ block: 'nearest' });
  } finally {
    active = null;
    show('cancel', false);
    document.querySelector('section').inert = false;
    $('account').inert = false;
    document.querySelector('.top').inert = false;
  }
}
$('cancel').onclick = () => api(root + '/tasks/' + active + '/cancel', {}).catch(fail);
bind('design', () => {
  if (!state.heads['circuit.json'] || confirm('从新规格重新设计？当前电路可以从版本历史找回。'))
    return run('design', $('spec').value, ['circuit.json']);
});
for (const name of ['retune', 'simulate'])
  bind(name, () => run(name, template(name).example, ['circuit.json']));
for (const name of ['outline', 'draft', 'endings'])
  bind(name, () =>
    run(name, $('instruction').value, name === 'draft' ? ['characters.md'] : ['chapter.md', 'characters.md']),
  );
bind('configure', () => run('configure', $('packages').value, ['environment.json']));
bind('verify', () => run('verify', template('verify').example, ['environment.json']));
bind('syntax', () => run('syntax', template('syntax').example, ['main.mjs']));
