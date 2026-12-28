// Single-file classic worker. The host injects Ferae (domain-sdk/platform).
Ferae.ready.then(context => {
  const t = (zh, en) => context.locale.startsWith('zh') ? zh : en;
  const bindings = context.tools.filter(binding => binding.tool === 'plot_csv');
  let input = null, chart = null, original = '', text = '', selected = '0', busy = false;
  let status = bindings.length ? '' : t('当前项目没有可用的制图工具。', 'No plotting tool available in this project.');

  let confirmOpen = false;
  function render() {
    if (confirmOpen) return Ferae.render([
      { type: 'title', text: t('CSV 尚未保存', 'Unsaved CSV changes') },
      { type: 'text', text: t('打开另一个版本将放弃这些修改。取消选择或读取失败时会保留草稿。',
        'Opening another version discards these edits. Cancelling the picker or a failed read keeps your draft.') },
      { type: 'textarea', id: 'data', label: t('当前草稿', 'Current draft'), value: text, disabled: true },
      { type: 'button', id: 'keep', label: t('继续编辑', 'Keep editing'), primary: true },
      { type: 'button', id: 'discard', label: t('放弃修改并打开版本', 'Discard edits and open a version') },
    ]);
    Ferae.render([
      { type: 'title', text: t('CSV 数据与图表', 'CSV data & charts') },
      { type: 'text', text: t('首行为表头，第一列是标签，第二列是数值。最多绘制前 2000 行。',
        'Use column labels, then categories and numeric values. Up to 2,000 points.') },
      { type: 'textarea', id: 'data', label: input ? 'CSV · ' + input.id.slice(0, 8) : 'CSV', value: text,
        rows: 6, disabled: busy || !context.canWrite, placeholder: 'month,count\nJan,12\nFeb,18\nMar,15' },
      ...(bindings.length ? [{ type: 'select', id: 'env', label: t('工具与执行环境', 'Tool and environment'),
        options: bindings.map((b, i) => ({ label: b.tool + ' · v' + b.version + ' · ' + b.environment, value: String(i) })),
        value: selected, disabled: busy }] : []),
      { type: 'button', id: 'open', label: t('打开 CSV 版本', 'Open CSV version'), disabled: busy },
      { type: 'button', id: 'save', label: t('保存 CSV', 'Save CSV'), disabled: busy || !context.canWrite },
      ...(bindings.length ? [{ type: 'button', id: 'plot', primary: true, label: t('生成 SVG', 'Generate SVG'),
        disabled: busy || !context.canWrite }] : []),
      { type: 'status', text: status },
      ...(chart ? [{ type: 'figure', version_id: chart.id, label: t('固定版本折线图', 'Pinned line chart') }] : []),
    ]);
  }
  Ferae.onAction(async ({ id, fields }) => {
    if (busy) return;
    if (confirmOpen) {
      if (id !== 'keep' && id !== 'discard') return;
      confirmOpen = false;
      if (id === 'keep') return render();
      id = 'open';
    } else {
      if (id === 'keep' || id === 'discard') return;
      selected = fields.env ?? '0';
      text = fields.data;
      if (id === 'open' && text !== original) {
        confirmOpen = true;
        return render();
      }
    }
    busy = true;
    render();
    try {
      if (id === 'open') {
        const chosen = await Ferae.pick(['csv']);
        const file = await Ferae.read(chosen.id);
        input = file.version;
        // Compare what a textarea actually renders, but keep the selected
        // immutable version (including CRLF bytes) until the user edits.
        text = original = file.text.replace(/\r\n?/g, '\n');
        chart = null;
        status = t('已打开 ', 'Opened ') + input.id;
      } else {
        if (!text.trim()) throw new Error(t('请填写 CSV。', 'Enter the CSV data.'));
        if (!input || text !== original) {
          input = await Ferae.save({ kind: 'csv', base_id: input?.id ?? null, text });
          original = text;
        }
        status = t('CSV 版本 ', 'CSV version ') + input.id;
        if (id === 'plot') {
          const run = await Ferae.run({ ...bindings[Number(selected)], kind: 'svg',
            base_id: chart?.id ?? null, input_version_ids: [input.id] });
          for await (const event of Ferae.subscribe(run.id)) {
            status = event.stage + ' · ' + event.status;
            render();
            if (event.error_code) throw new Error(event.error_code);
            if (event.status === 'succeeded' && event.result) {
              chart = (await Ferae.read(event.result.version_id)).version;
              status = t('SVG 版本 ', 'SVG version ') + chart.id;
            }
          }
        }
      }
    } catch (error) {
      status = error.code === 'version_conflict' ? t('基线已变化。请先保留草稿，再打开最新版本。',
        'The baseline changed. Keep a copy of your draft before reopening.') : error.message;
    } finally {
      busy = false;
      render();
    }
  });
  render();
});
