// Classic worker. The host supplies Ferae, verified bindings and the review dialogs.
Ferae.ready.then(context => {
  const t = (zh, en) => context.locale.startsWith('zh') ? zh : en;
  const choices = context.tools.filter(binding => binding.tool === 'csv_summary');
  // A native select cannot wrap. Keep long environment IDs in a numbered,
  // wrapping key. Selection changes reach the worker only on a button press.
  const environmentKey = [];
  const options = choices.map(({ environment }, i) => {
    const value = String(i);
    if (environment.length <= 14) return { value, label: environment };
    const prefix = '#' + (i + 1) + ' · ';
    environmentKey.push(prefix + environment);
    return { value, label: prefix + environment.slice(0, 6) + '…' + environment.slice(-4) };
  });
  let csv = null, original = '', text = '', selected = '0', report = null, status = '', busy = false;
  let conflictBase = null;

  function render() {
    Ferae.render([
      { type: 'title', text: t('CSV 描述性统计', 'CSV descriptive statistics') },
      { type: 'text', text: t(
        '首行填两列表头。每行填写标签和数值，空值不计入统计。最多 2 万条，数值最多 12 位整数和 6 位小数。',
        'Use a header, then labels and values. Blank values are excluded. Up to 20,000 rows and 12 integer plus 6 decimal digits.') },
      { type: 'textarea', id: 'data', label: csv ? 'CSV · ' + csv.id.slice(0, 8) : 'CSV',
        value: text, rows: 6, placeholder: 'sensor,value\nA,12\nB,15\nC,\nD,21\nE,12', disabled: busy || !context.canWrite },
      { type: 'button', id: 'open', label: t('打开 CSV 版本', 'Open CSV version'), disabled: busy },
      ...(conflictBase ? [
        { type: 'text', text: t('副本会保留来源版本 ', 'The copy will reference the original version ') + conflictBase },
        { type: 'button', id: 'copy', label: t('另存 CSV 副本', 'Save CSV as a copy'), disabled: busy || !context.canWrite },
      ] : [{ type: 'button', id: 'save', label: t('保存 CSV', 'Save CSV'), disabled: busy || !context.canWrite }]),
      ...(choices.length ? [
        { type: 'select', id: 'env', label: t('执行环境', 'Execution environment'), options, value: selected, disabled: busy },
        ...(environmentKey.length ? [{ type: 'text', text: environmentKey.join('\n') }] : []),
        // All bindings come from the same pinned package.
        { type: 'text', text: 'csv_summary · SHA-256 ' + choices[0].version },
        { type: 'button', id: 'run', label: t('生成统计报告', 'Generate summary'), primary: true,
          disabled: busy || !context.canWrite || !!conflictBase },
      ] : [{ type: 'text', text: t('此项目尚无可用的 csv_summary 程序。请核对前端、程序与环境授权。',
        'No csv_summary binding in this project. Check frontend, program and environment grants.') }]),
      { type: 'status', text: status },
      ...(report ? [
        { type: 'text', text: t('报告版本 ', 'Report version ') + report.version.id },
        { type: 'code', text: report.text },
      ] : []),
    ]);
  }

  async function calculate() {
    const binding = choices[Number(selected)];
    if (!binding) throw new Error(t('请重新选择环境。', 'Select an environment.'));
    const run = await Ferae.run({ ...binding, kind: 'markdown', base_id: null, input_version_ids: [csv.id] });
    for await (const event of Ferae.subscribe(run.id)) {
      status = event.stage + ' · ' + event.status;
      if (event.error_code === 'plugin_nonzero_exit') {
        status = t(
          '未生成报告。请检查 CSV 是否有两列表头和每行的标签。第二列至少需要一个数值，请把 NaN 等无效值改为数字或留空。若仍失败，请查看任务记录。',
          'No report was generated. Check the two-column header and row labels. Keep at least one number in the second column. Replace NaN and other invalid values with numbers or blanks. If this persists, check the task history.',
        ) + ' (' + event.error_code + ')';
        return;
      }
      if (event.error_code) throw new Error(event.error_code);
      if (event.status === 'succeeded' && event.result) {
        report = await Ferae.read(event.result.version_id);
        status = t('已生成报告，输入版本 ', 'Report created from version ') + csv.id;
        return;
      }
      render();
      if (event.status === 'unknown') return;
    }
  }

  Ferae.onAction(async ({ id, fields }) => {
    if (busy) return;
    busy = true;
    selected = fields.env ?? '0';
    text = fields.data;
    if (text !== original) report = null;
    render();
    try {
      if (id === 'open') {
        if (text !== original) throw new Error(conflictBase
          ? t('请先另存 CSV 副本。', 'Save a copy of your CSV first.')
          : t('请先保存当前 CSV。', 'Save the current CSV first.'));
        const chosen = await Ferae.pick(['csv']);
        const file = await Ferae.read(chosen.id);
        csv = file.version;
        // Textareas normalize line endings. Keep the pinned bytes if no edits were made.
        original = text = file.text.replace(/\r\n?/g, '\n');
        report = null;
        conflictBase = null;
      } else if (id === 'save' || id === 'run' || id === 'copy') {
        if (!context.canWrite) return;
        if (!text.trim()) throw new Error(t('请填写或选择 CSV。', 'Enter or open a CSV.'));
        if (id === 'copy') {
          if (!conflictBase) return;
          // A separate user action creates a new artifact. Keep the pinned
          // source and the draft until the host confirms a successful save.
          csv = await Ferae.save({ kind: 'csv', text, base_id: null, input_version_ids: [conflictBase] });
          original = text;
          conflictBase = null;
          status = t('已另存 CSV 副本 ', 'CSV copy saved ') + csv.id;
          return;
        }
        if (conflictBase) return;
        if (!csv || text !== original) {
          try {
            csv = await Ferae.save({ kind: 'csv', text, base_id: csv?.id ?? null });
          } catch (error) {
            if (!csv || error.code !== 'version_conflict') throw error;
            conflictBase = csv.id;
            status = t('CSV 已有新版本。草稿已保留，请另存副本。', 'A newer CSV exists. Save your draft as a copy.');
            return;
          }
          original = text;
        }
      }
      status = t('CSV 版本 ', 'CSV version ') + csv.id;
      if (id === 'run') {
        report = null;
        render();
        await calculate();
      }
    } catch (error) {
      status = id === 'copy' && error.code === 'user_denied'
        ? t('未保存副本。草稿已保留，可以重试。', 'Copy declined. Your draft is available to retry.')
        : error.message;
    } finally {
      busy = false;
      render();
    }
  });
  render();
});
