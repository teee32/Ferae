import { computed, defineComponent, h, onUnmounted, ref, shallowRef } from '@vue/runtime-core';
import { connect, type Action, type Context, type FileVersion } from '../../domain-sdk/platform/index.js';
import { block, mount } from './renderer.js';
import { designText, fields, fromFields, ranges, readDesign, response, type Circuit } from './filter.js';

const ui = connect();
const initial = { targetHz: 1000, capacitanceNF: 10, resistanceOhm: 15915.5 };
const strings = (c: Circuit) => Object.fromEntries(fields.map(key => [key, String(c[key])]));

async function start(context: Context) {
  const t = (zh: string, en: string) => context.locale.startsWith('zh') ? zh : en;
  const labels = (key: keyof Circuit) => ({
    targetHz: t('目标频率 (Hz)', 'Target frequency (Hz)'),
    resistanceOhm: t('串联电阻 (Ω)', 'Series resistance (Ω)'),
    capacitanceNF: t('并联电容 (nF)', 'Shunt capacitance (nF)'),
  })[key];

  const preview = shallowRef<Circuit | null>(initial);
  const sweep = computed(() => preview.value && response(preview.value));
  const BodeTable = defineComponent(() => () => {
    const result = sweep.value;
    if (!result) return null;
    return [
      block('summary', { type: 'title', text: t('上次计算', 'Last calculation') }),
      block('cutoff', { type: 'text', text: t('半功率频率 ', 'Half-power frequency ') +
        Number(result.cutoff.toPrecision(7)) + ' Hz · ' + t('相对目标偏差 ', 'Target deviation ') +
        Number(result.deviation.toPrecision(5)) + '%' }),
      block('samples', { type: 'table', headers: ['Hz', 'dB', '°'], rows: [0, 100, 200, 300, 400]
        .map(i => result.rows[i].map(n => String(Number(n.toPrecision(6))))) }),
    ];
  });

  const App = defineComponent(() => {
    const busy = ref(false), replace = ref(false), status = ref('');
    const draft = shallowRef(strings(initial));
    const design = shallowRef<FileVersion>(), data = shallowRef<FileVersion>(), chart = shallowRef<FileVersion>();
    let baseline = initial;
    const matched = computed(() => design.value && preview.value && designText(preview.value) === designText(baseline));
    const binding = () => context.tools.find(b => b.tool === 'plot_csv' && b.environment === 'local' && b.version === '1');

    function load(model: Circuit, file: FileVersion) {
      baseline = model;
      design.value = file;
      preview.value = model;
      draft.value = strings(model);
      data.value = chart.value = undefined;
    }

    async function plot() {
      const tool = binding();
      if (!tool || !data.value) return;
      const run = await ui.run({ ...tool, kind: 'svg', input_version_ids: [data.value.id] });
      for await (const event of ui.subscribe(run.id)) {
        status.value = event.stage + ' · ' + event.status;
        if (event.status === 'succeeded' && event.result) {
          chart.value = (await ui.read(event.result.version_id)).version;
          status.value = 'SVG · ' + chart.value.id;
        }
      }
    }

    async function act({ id, fields: form }: Action) {
      if (busy.value) return;
      if (replace.value) {
        replace.value = false;
        if (id !== 'discard') return;
        id = 'open';
      } else {
        draft.value = form;
        if (id === 'open' && fields.some(k => form[k] !== String(baseline[k]))) {
          replace.value = true;
          return;
        }
      }
      busy.value = true;
      status.value = '';
      try {
        if (id === 'open') {
          const { text, version } = await ui.read((await ui.pick(['json'])).id);
          load(readDesign(text), version);
          status.value = t('已载入电路参数。', 'Circuit loaded.');
          return;
        }
        const model = fromFields(draft.value);
        preview.value = model;
        if (id === 'preview' || !context.canWrite) return;
        if (id === 'save' || id === 'copy') {
          const version = await ui.save({ text: designText(model), kind: 'json',
            base_id: id === 'copy' ? null : design.value?.id ?? null });
          load(model, version);
          status.value = t('已保存电路参数。', 'Circuit saved.');
        } else if (!matched.value || !design.value) {
          status.value = t('参数已变化。请先保存电路参数。', 'Inputs changed. Save the circuit first.');
        } else if (id === 'export') {
          data.value = await ui.save({ kind: 'csv', input_version_ids: [design.value.id], text: sweep.value!.csv });
          chart.value = undefined;
          status.value = t('已导出 401 个采样点。', 'Exported 401 samples.');
        } else if (id === 'plot') {
          await plot();
        }
      } catch (error) {
        if (error instanceof RangeError && fields.some(k => k === error.message)) {
          const key = error.message as keyof Circuit;
          preview.value = null;
          status.value = labels(key) + t(' 范围为 ', ' range ') + ranges[key].join(' – ');
        } else {
          status.value = id === 'open' ? t('未载入。请选择兼容的电路 JSON。', 'Not loaded. Select a compatible circuit JSON.')
            : t('操作未完成。请核对项目版本和授权，必要时另存副本。', 'Not completed. Check versions and access or save a copy.');
        }
      } finally {
        busy.value = false;
      }
    }

    // Context events include resizes. Preserve text the user has not yet
    // submitted. The host already handles theme, layout and write revocation.
    onUnmounted(ui.onContext(next => { context = next; }));
    onUnmounted(ui.onAction(act));
    return () => {
      const writeDisabled = busy.value || !context.canWrite;
      const button = (id: string, label: string, disabled = busy.value, primary = false) =>
        block(id, { type: 'button', id, label, disabled, primary });
      if (replace.value) return [
        block('confirm', { type: 'title', text: t('打开版本会丢弃当前参数修改', 'Opening a version discards draft inputs') }),
        button('keep', t('继续编辑', 'Keep editing')), button('discard', t('放弃修改并打开', 'Discard and open')),
      ];
      return [
        block('title', { type: 'title', text: t('一阶 RC 低通', 'First-order RC low-pass') }),
        block('limits', { type: 'text', text: t('理想电压源，输出无负载。按目标频率的 0.01 到 100 倍对数等距采样。',
          'Ideal source with no output load. Log-spaced samples cover 0.01 to 100 times the target frequency.') }),
        ...fields.map(id => block(id, { type: 'input', id, label: labels(id), value: draft.value[id], disabled: busy.value })),
        button('preview', t('计算频响', 'Calculate response'), busy.value, true),
        button('open', t('打开电路参数', 'Open circuit')),
        button('save', t('保存电路参数', 'Save circuit'), writeDisabled),
        ...(design.value ? [button('copy', t('另存电路副本', 'Save a copy'), writeDisabled)] : []),
        ...(matched.value && !data.value ? [button('export', t('导出频响 CSV', 'Export sweep CSV'), writeDisabled)] : []),
        ...(matched.value && data.value && binding() && !chart.value
          ? [button('plot', t('生成增益图', 'Plot gain'), writeDisabled)] : []),
        block('status', { type: 'status', text: status.value }),
        ...(design.value ? [block('params', { type: 'text', text: 'JSON · ' + design.value.id })] : []),
        ...(matched.value && data.value ? [block('csv', { type: 'text', text: 'CSV · ' + data.value.id })] : []),
        h(BodeTable, { key: 'preview-table' }),
        ...(matched.value && chart.value ? [block('chart', { type: 'figure', version_id: chart.value.id,
          label: t('理想增益与频率', 'Ideal gain by frequency') })] : []),
      ];
    };
  });
  mount(ui, App);
}

void ui.ready.then(start);
