Ferae.ready.then(context => {
  const t = (zh, en) => context.locale.startsWith('zh') ? zh : en;
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const marker = new RegExp('^SVG[ \\t]*·[ \\t]*(' + uuid + ')[ \\t]*·[ \\t]*(' + uuid + ')$', 'i');
  const reference = chart => 'SVG · ' + chart.artifact_id + ' · ' + chart.id;
  let base = null, chart = null, pending = [], text = '', original = '', status = '', busy = false;

  let originalReferences = '';
  const references = () => (chart ? [chart] : pending).map(reference).join('\n');
  const tracksReferences = typeof Ferae.markDraftChanged === 'function';

  // The Markdown file is authorized. IDs found in its text are not file
  // capabilities. Keep them separate from both the editable body and chart.
  function splitReport(source) {
    const rows = source.replace(/\r\n?/g, '\n').split('\n');
    const body = [], references = [];
    for (let i = 0; i < rows.length; i++) {
      const match = marker.exec(rows[i].trim());
      if (!match) { body.push(rows[i]); continue; }
      references.push({ artifact_id: match[1].toLowerCase(), id: match[2].toLowerCase() });
      // Remove the separator and final newline added by this editor only.
      if (body.at(-1) === '') body.pop();
      if (i === rows.length - 2 && rows.at(-1) === '') break;
    }
    return { text: body.join('\n'), references };
  }

  let confirmOpen = false;
  function render() {
    if (confirmOpen) return Ferae.render([
      { type: 'title', text: t('正文或图表引用尚未保存', 'Unsaved text or citation') },
      { type: 'text', text: t('打开另一个版本将放弃这些修改。取消选择或读取失败时会保留草稿。',
        'Opening another version discards these edits. Cancelling the picker or a failed read keeps your draft.') },
      { type: 'textarea', id: 'body', label: t('当前草稿', 'Current draft'), value: text, disabled: true },
      { type: 'button', id: 'keep', label: t('继续编辑', 'Keep editing'), primary: true },
      { type: 'button', id: 'discard', label: t('放弃修改并打开版本', 'Discard edits and open a version') },
    ]);
    const disabled = busy || !context.canWrite;
    const hasReference = !!chart || pending.length > 0;
    const multiple = pending.length > 1;
    Ferae.render([
      { type: 'title', text: t('Markdown 写作', 'Markdown writing') },
      { type: 'text', text: t('此编辑器支持一张固定版本的图表。请在宿主中核对正文和引用。',
        'This editor supports one pinned chart. Review the text and citation in the host.') },
      { type: 'textarea', id: 'body', label: base ? 'Markdown · ' + base.id.slice(0, 8) : 'Markdown',
        rows: 9, value: text, disabled, placeholder: t('# 观察记录', '# Observations') },
      { type: 'button', id: 'open', label: t('打开 Markdown 版本', 'Open Markdown version'), disabled: busy },
      ...(pending.length ? [
        { type: 'text', text: multiple
          ? t('旧报告包含多条引用。请明确替换或移除全部引用后再保存。共 ', 'Replace or remove all legacy citations before saving. Count ') + pending.length
          : t('原图尚未授权。请重新选择原版本，或明确替换或移除引用后再保存。',
            'The original chart is not authorized. Select the same version again, replace it or remove it before saving.') },
        { type: 'text', text: pending.slice(0, 3).map(reference).join('\n') },
      ] : []),
      ...(pending.length === 1 ? [
        { type: 'button', id: 'confirm', label: t('重新确认原图', 'Confirm original chart'), disabled: busy },
      ] : []),
      ...(!tracksReferences ? [{ type: 'text', text: t('请升级宿主后再修改图表引用。',
        'Upgrade the host to change chart citations.') }] : hasReference ? [
        { type: 'button', id: 'replace', disabled, label: multiple
          ? t('替换全部 SVG 引用', 'Replace all SVG citations') : t('替换 SVG 版本', 'Replace SVG version') },
        { type: 'button', id: 'remove', disabled, label: multiple
          ? t('移除全部 SVG 引用', 'Remove all SVG citations') : t('移除 SVG 引用', 'Remove SVG citation') },
      ] : [{ type: 'button', id: 'pin', label: t('引用 SVG 版本', 'Pin SVG version'), disabled }]),
      { type: 'button', id: 'save', label: t('保存 Markdown', 'Save Markdown'), primary: true, disabled: disabled || !!pending.length },
      { type: 'status', text: status },
      ...(chart ? [
        { type: 'text', text: reference(chart) },
        { type: 'figure', version_id: chart.id, label: t('引用的图表', 'Pinned chart') },
      ] : []),
    ]);
  }

  Ferae.onAction(async action => {
    if (busy) return;
    let { id } = action;
    if (confirmOpen) {
      if (id !== 'keep' && id !== 'discard') return;
      confirmOpen = false;
      if (id === 'keep') return render();
      id = 'open';
    } else {
      if (id === 'keep' || id === 'discard') return;
      text = action.fields.body;
      if (id === 'open' && (text !== original || references() !== originalReferences)) {
        confirmOpen = true;
        return render();
      }
    }
    busy = true;
    render();
    try {
      if (id === 'open') {
        const chosen = await Ferae.pick(['markdown']);
        const file = await Ferae.read(chosen.id);
        const report = splitReport(file.text);
        base = file.version;
        original = text = report.text;
        pending = report.references;
        chart = null;
        originalReferences = references();
        status = t('已打开 ', 'Opened ') + base.id;
      } else if (id === 'confirm' || id === 'replace' || (id === 'pin' && !pending.length && !chart)) {
        const chosen = await Ferae.pick(['svg']);
        if (id === 'confirm' && (pending.length !== 1 || reference(chosen) !== reference(pending[0]))) {
          throw new Error(t('所选版本与原图不同。要换图，请选择「替换 SVG 版本」。',
            'The selected version differs. Use Replace SVG version to change the chart.'));
        }
        const next = (await Ferae.read(chosen.id)).version;
        // Re-authorizing the original isn't an edit. Commit a change to our
        // state only once the host has accepted the matching user gesture.
        if (references() !== reference(next)) await Ferae.markDraftChanged(action);
        chart = next;
        pending = [];
        status = t('固定图表 ', 'Pinned chart ') + chart.id;
      } else if (id === 'remove' && (chart || pending.length)) {
        await Ferae.markDraftChanged(action);
        pending = [];
        chart = null;
        status = t('已移除引用，保存后生效。', 'Citation removed. Save to publish the change.');
      } else if (id === 'save') {
        if (pending.length) throw new Error(t('请先处理原图引用。', 'Resolve the existing citation first.'));
        if (!text.trim()) throw new Error(t('请填写正文。', 'Enter the report text.'));
        if (/SVG[ \t]*·/i.test(text)) throw new Error(t('请从正文移除 SVG · 标记，使用图表按钮选择版本。',
          'Remove the reserved SVG · marker from the text and select a chart with the buttons.'));
        const body = chart ? text + '\n\n' + reference(chart) + '\n' : text;
        if (new TextEncoder().encode(body).length > 512 * 1024) {
          throw new Error(t('正文和图表引用合计不能超过 512 KiB。', 'Text and citation together must fit in 512 KiB.'));
        }
        base = await Ferae.save({ kind: 'markdown', text: body, base_id: base?.id ?? null,
          input_version_ids: chart ? [chart.id] : [] });
        original = text;
        originalReferences = references();
        status = t('已发布版本 ', 'Published version ') + base.id;
      }
    } catch (error) {
      status = error.code === 'gesture_required' ? t('操作已过期，尚未应用修改。请重新操作。',
        'The action expired. No changes were applied. Please try again.')
        : error.code === 'version_conflict' ? t('基线已变化。请先保留草稿，再打开最新版本。',
          'The baseline changed. Keep a copy of your draft before reopening.') : error.message;
    } finally {
      busy = false;
      render();
    }
  });
  render();
});
