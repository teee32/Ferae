// Adapted data only. See NOTICE.txt and UPSTREAM-LICENSE.txt.
// The converter verifies the signed-off npm archive and emits this data line.
const categories = [["marketing","Marketing",25],["engineering","Engineering",35],["operations","Operations",15],["sales","Sales",15],["rd","R&D",10]];

Ferae.ready.then(context => {
  const t = (zh, en) => context.locale.startsWith('zh') ? zh : en;
  const labels = ['市场', '工程', '运营', '销售', '研发'];
  const fields = Object.fromEntries(categories.map(([id,, percent]) => [id, String(percent)]));
  fields.total = '10000.00';
  let original = { ...fields };
  let version = null, result = null, busy = false, status = '';

  // Work only in integer cents and hundredths of a percent. The largest
  // intermediate product stays below 10^14, within exact JS integers.
  function units(value) {
    const parsed = /^([0-9]{1,8})(?:\.([0-9]{1,2}))?$/.exec(value);
    if (!parsed) throw new Error(t('请输入非负数，最多 8 位整数和 2 位小数。', 'Use up to eight digits and two decimals.'));
    return Number(parsed[1]) * 100 + Number((parsed[2] ?? '').padEnd(2, '0'));
  }
  function decimal(n) {
    return Math.floor(n / 100) + '.' + String(n % 100).padStart(2, '0');
  }
  function allocate(values) {
    const total = units(values.total);
    if (!total) throw new Error(t('预算总额必须大于零。', 'Total budget must be positive.'));
    const weights = categories.map(([id]) => units(values[id]));
    const sum = weights.reduce((a, b) => a + b, 0);
    if (sum !== 10000) throw new Error(t('占比合计须为 100%，当前为 ', 'Shares must total 100%. Current total is ') + decimal(sum) + '%');
    const shares = weights.map((weight, i) => ({
      i, cents: Math.floor(total * weight / 10000), remainder: (total * weight) % 10000,
    }));
    // Distribute residual cents deterministically, preserving the exact total.
    const extra = total - shares.reduce((sum, part) => sum + part.cents, 0);
    const ordered = [...shares].sort((a, b) => b.remainder - a.remainder || a.i - b.i);
    for (let i = 0; i < extra; i++) ordered[i].cents++;
    return shares.map(({ i, cents }) => [categories[i][1], decimal(cents), decimal(weights[i])]);
  }
  const csv = rows => 'Category,Amount,Percent\n' + rows.map(row => row.join(',')).join('\n') + '\n';

  function parse(text) {
    const invalid = () => new Error(t('请选择此工作台保存的预算 CSV。', 'Choose a CSV saved by this budget editor.'));
    if (text.length > 1024) throw invalid();
    const normalized = text.replaceAll('\r\n', '\n');
    const rows = normalized.trimEnd().split('\n').slice(1);
    if (rows.length !== categories.length) throw invalid();
    const values = {};
    let total = 0;
    for (const [i, row] of rows.entries()) {
      const [name, amount, percent] = row.split(',');
      if (name !== categories[i][1]) throw invalid();
      total += units(amount);
      values[categories[i][0]] = percent;
    }
    values.total = decimal(total);
    if (csv(allocate(values)) !== normalized) throw invalid();
    return values;
  }

  let confirmOpen = false;
  function render() {
    if (confirmOpen) return Ferae.render([
      { type: 'title', text: t('预算参数尚未保存', 'Unsaved budget changes') },
      { type: 'text', text: t('打开另一个版本将放弃这些修改。取消选择或读取失败时会保留草稿。',
        'Opening another version discards these edits. Cancelling the picker or a failed read keeps your draft.') },
      { type: 'button', id: 'keep', label: t('继续编辑', 'Keep editing'), primary: true },
      { type: 'button', id: 'discard', label: t('放弃修改并打开版本', 'Discard edits and open a version') },
    ]);
    const headers = [t('类别', 'Category'), t('金额', 'Amount'), t('占比', 'Share')];
    Ferae.render([
      { type: 'title', text: t('预算分配', 'Budget allocation') },
      { type: 'text', text: t('默认占比取自 MCP Apps 示例。只在确认保存时写入项目。', 'Default shares come from an MCP Apps example. Saving requires confirmation.') },
      { type: 'input', id: 'total', label: t('预算总额', 'Total budget'), value: fields.total, disabled: busy },
      ...categories.map(([id, name], i) => ({
        type: 'input', id, label: t(labels[i], name) + ' (%)', value: fields[id], disabled: busy,
      })),
      { type: 'button', id: 'calculate', label: t('计算分配', 'Calculate'), disabled: busy, primary: true },
      { type: 'button', id: 'open', label: t('打开预算 CSV', 'Open budget CSV'), disabled: busy },
      { type: 'button', id: 'save', label: t('保存预算 CSV', 'Save budget CSV'), disabled: busy || !context.canWrite },
      ...(version ? [{ type: 'button', id: 'copy', label: t('另存副本', 'Save a copy'), disabled: busy || !context.canWrite }] : []),
      { type: 'status', text: status },
      ...(result ? [{ type: 'table', headers, rows: result.map(([name, amount, percent], i) =>
        [t(labels[i], name), amount, percent + '%']) }] : []),
    ]);
  }

  Ferae.onAction(async ({ id, fields: edited }) => {
    if (busy) return;
    if (confirmOpen) {
      if (id !== 'keep' && id !== 'discard') return;
      confirmOpen = false;
      if (id === 'keep') return render();
      id = 'open';
    } else {
      if (id === 'keep' || id === 'discard') return;
      for (const key of Object.keys(fields)) fields[key] = edited[key];
      if (id === 'open' && Object.keys(fields).some(key => fields[key] !== original[key])) {
        confirmOpen = true;
        return render();
      }
    }
    busy = true;
    result = null;
    status = '';
    render();
    try {
      if (id === 'open') {
        const selected = await Ferae.pick(['csv']);
        const file = await Ferae.read(selected.id);
        Object.assign(fields, parse(file.text));
        original = { ...fields };
        version = file.version.id;
      }
      result = allocate(fields);
      if (id === 'save' || id === 'copy') {
        if (!context.canWrite) throw new Error(t('没有写入权限。', 'No write access.'));
        const saved = await Ferae.save({ kind: 'csv', base_id: id === 'copy' ? null : version, text: csv(result) });
        original = { ...fields };
        version = saved.id;
      }
      status = id === 'calculate'
        ? t('已分配 ', 'Allocated ') + decimal(units(fields.total))
        : t('预算版本 ', 'Budget version ') + version;
    } catch (error) {
      status = error.code === 'version_conflict'
        ? t('基线已变化。可以另存副本，或重新打开最新版本。', 'The baseline changed. Save a copy or open the latest version.')
        : error.message;
    } finally {
      busy = false;
      render();
    }
  });
  result = allocate(fields);
  render();
});
