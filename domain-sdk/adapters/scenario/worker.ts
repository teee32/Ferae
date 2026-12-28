// Original functions are unmodified. See NOTICE.txt for attribution and the
// exact source release. This adapter runs in a classic, capability-limited Worker.
import { connect, type Block, type FileVersion } from '../../platform/index.js';
import { calculateProjections, calculateSummary } from './upstream/lib/calculations.js';
import type { ScenarioInputs } from './upstream/types.js';

const ui = connect();
type Parameter = keyof ScenarioInputs;
const parameters: [Parameter, string, string, string][] = [
  ['startingMRR', '月初订阅收入（美元）', 'Initial monthly subscription revenue (USD)', '10000'],
  ['monthlyGrowthRate', '每月新增率 (%)', 'Monthly growth (%)', '6'],
  ['monthlyChurnRate', '每月流失率 (%)', 'Monthly churn (%)', '2'],
  ['grossMargin', '毛利率 (%)', 'Gross margin (%)', '80'],
  ['fixedCosts', '每月固定成本（美元）', 'Fixed monthly costs (USD)', '8500'],
];
type Form = Record<string, string>;
const decimal = (n: number) => n.toFixed(2);
const documentText = (inputs: ScenarioInputs) => JSON.stringify({ scenario: 1, inputs }, null, 2) + '\n';

void ui.ready.then(context => {
  // Theme and dimensions are applied by the renderer. Avoid repopulating
  // fields on resize while the user has edits the Worker has not received.
  ui.onContext(next => { context = next; });
  const t = (zh: string, en: string) => context.locale.startsWith('zh') ? zh : en;
  let fields: Form = Object.fromEntries(parameters.map(([key,,, initial]) => [key, initial]));
  let source: FileVersion | undefined;
  let original = { ...fields };
  let saved = '';
  let busy = false, status = '';
  let preview: Block[] = [];

  function validate(form: Form) {
    const inputs = {} as ScenarioInputs;
    for (const [key, zh, en] of parameters) {
      const amount = key === 'startingMRR' || key === 'fixedCosts';
      const raw = form[key]?.trim() ?? '';
      if (!/^[0-9]{1,9}(?:\.[0-9]{1,2})?$/.test(raw) || (!amount && Number(raw) > 100))
        throw new Error(t(zh, en) + t(' 需要非负数，最多两位小数。百分比上限为 100。',
          ' must have up to two decimal places. Percentages must be between 0 and 100.'));
      inputs[key] = Number(raw);
    }
    if (!inputs.startingMRR || inputs.monthlyChurnRate - inputs.monthlyGrowthRate >= 100)
      throw new Error(t('初始和首月收入都必须大于零。', 'Both initial and first-month revenue must be positive.'));
    return inputs;
  }

  function calculate(inputs: ScenarioInputs) {
    const rows = calculateProjections(inputs);
    const { totalRevenue, totalProfit, breakEvenMonth } = calculateSummary(rows, inputs);
    const result = rows.map(row => [String(row.month), ...[row.mrr, row.grossProfit, row.netProfit, row.cumulativeRevenue].map(decimal)]);
    const first = breakEvenMonth === null ? t('无', 'None') : String(breakEvenMonth);
    preview = [
      { type: 'title', text: t('上次计算结果（美元）', 'Last calculation (USD)') },
      { type: 'table', headers: [t('全年收入', 'Annual revenue'), t('全年利润', 'Annual profit'), t('首个非亏损月', 'First break-even month')],
        rows: [[decimal(totalRevenue), decimal(totalProfit), first]] },
      { type: 'table', headers: [t('月份', 'Month'), t('订阅收入', 'MRR'), t('毛利润', 'Gross profit'),
        t('净利润', 'Net profit'), t('累计收入', 'Cumulative revenue')], rows: result },
    ];
    return 'month,mrr,gross_profit,net_profit,cumulative_revenue\n' + result.map(row => row.join(',')).join('\n') + '\n';
  }

  let confirmOpen = false;
  function render() {
    if (confirmOpen) return ui.render([
      { type: 'title', text: t('测算参数尚未保存', 'Unsaved assumptions') },
      { type: 'text', text: t('打开另一个版本将放弃这些修改。取消选择或读取失败时会保留草稿。',
        'Opening another version discards these edits. Cancelling the picker or a failed read keeps your draft.') },
      { type: 'button', id: 'keep', label: t('继续编辑', 'Keep editing'), primary: true },
      { type: 'button', id: 'discard', label: t('放弃修改并打开版本', 'Discard edits and open a version') },
    ]);
    const readOnly = busy || !context.canWrite;
    ui.render([
      { type: 'title', text: t('订阅收入情景分析', 'Subscription revenue scenarios') },
      { type: 'text', text: t('按新增率减流失率逐月复利。固定成本按月扣除。结果为假设测算，金额显示至分。',
        'Monthly compounding uses growth less churn. Fixed costs recur monthly. Estimates are shown to the nearest cent.') },
      ...parameters.map(([id, zh, en]): Block => ({ type: 'input', id, label: t(zh, en), value: fields[id], disabled: busy })),
      { type: 'button', id: 'preview', label: t('测算 12 个月', 'Project 12 months'), primary: true, disabled: busy },
      { type: 'button', id: 'open', label: t('用版本替换参数', 'Replace inputs from version'), disabled: busy },
      { type: 'button', id: 'save', label: t('保存参数版本', 'Save assumptions'), disabled: readOnly },
      ...(source ? [
        { type: 'button', id: 'copy', label: t('另存副本', 'Save a copy'), disabled: readOnly } as const,
        { type: 'button', id: 'csv', label: t('导出预测 CSV', 'Export projection CSV'), disabled: readOnly } as const,
        { type: 'text', text: t('参数版本 ', 'Assumptions version ') + source.id } as const,
      ] : []),
      { type: 'status', text: status },
      ...preview,
    ]);
  }

  async function open() {
    const file = await ui.read((await ui.pick(['json'])).id);
    const invalid = () => new Error(t('请选择本工作台保存的参数 JSON。', 'Choose a JSON file saved by this tool.'));
    if (file.text.length > 1024) throw invalid();
    let parsed;
    try { parsed = JSON.parse(file.text); } catch { throw invalid(); }
    const form = Object.fromEntries(parameters.map(([key]) => [key, String(parsed?.inputs?.[key])]));
    const inputs = validate(form);
    if (file.text !== documentText(inputs)) throw invalid();
    fields = form;
    original = { ...fields };
    saved = file.text;
    source = file.version;
    calculate(inputs);
    status = t('已载入并重新测算。', 'Inputs loaded and recalculated.');
  }

  ui.onAction(async ({ id, fields: edited }) => {
    if (busy) return;
    if (confirmOpen) {
      if (id !== 'keep' && id !== 'discard') return;
      confirmOpen = false;
      if (id === 'keep') return render();
      id = 'open';
    } else {
      if (id === 'keep' || id === 'discard') return;
      fields = edited;
      if (id === 'open' && parameters.some(([key]) => fields[key] !== original[key])) {
        confirmOpen = true;
        return render();
      }
    }
    busy = true;
    preview = [];
    status = '';
    render();
    try {
      if (id === 'open') return await open();
      const inputs = validate(fields);
      const csv = calculate(inputs);
      const text = documentText(inputs);
      if (id === 'save' || id === 'copy') {
        source = await ui.save({ kind: 'json', base_id: id === 'save' ? source?.id ?? null : null, text });
        original = { ...fields };
        saved = text;
        status = t('已保存参数。', 'Assumptions saved.');
      } else if (id === 'csv') {
        if (!source || saved !== text)
          throw new Error(t('参数已变更，请先保存再导出。', 'Save the changed assumptions before exporting.'));
        const version = await ui.save({ kind: 'csv', input_version_ids: [source.id], text: csv });
        status = t('预测 CSV 版本 ', 'Projection CSV version ') + version.id;
      }
    } catch (error) {
      status = (error as { code?: string }).code === 'version_conflict'
        ? t('其他人已保存新版本。可以另存副本。', 'The head changed. Save a copy to keep your inputs.')
        : error instanceof Error ? error.message : t('操作失败。', 'Request failed.');
    } finally {
      busy = false;
      render();
    }
  });
  render();
});
