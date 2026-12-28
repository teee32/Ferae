import type { Outcome } from './sources.js';

// Static vocabulary only. Never echo steps, filenames, arguments, stderr,
// model prose, numbers from a simulation or a user-supplied tool name.
export const failures = new Map([
  ['missing_column','找不到列，重新核对表头和列名后再选择数据。'],
  ['invalid_number','数值解析失败，先检查空值、单位和小数格式。'],
  ['missing_input','缺少输入，重查文件绑定和上游输出。'],
  ['csv_required','文件类型不匹配，先核实 CSV 格式。'],
  ['input_too_large','输入超限，先按来源分批处理。'],
  ['budget_exhausted','预算不足，先缩小本次任务范围并检查预留。'],
  ['invalid_parameter','参数校验失败，先核对参数类型与允许范围。'],
  ['timeout','执行超时，核对运行规模和时限。'],
  ['tool_timeout','工具超时，检查工具状态和工作量。'],
]);
export const tasks = {
  research_task:'文献检索',workflow:'工作流',agent_task:'Agent 任务',external_run:'项目计算',
};
export const methods = new Map([
  ['search','从固定修订检索原文，再核验定位和引用'],
  ['csv','按读取 CSV、选择两列、生成图表的顺序处理'],
  ['read','读取 CSV 后检查列名和数值类型'],
  ['compute','按已审环境和输入版本运行计算，复核产物'],
  ['agent','先明确任务范围，完成后核对结果和用量'],
  ['workflow','按已审核的工作流顺序检查输入和中间结果'],
]);
export function statement(src: Outcome) {
  const title = tasks[src.task];
  const method = methods.get(src.method)!;
  return src.result === 'failed' ? title+'失败观察。'+failures.get(src.reason)
    : title+'成功观察。'+method+'。相同方法仍需按新任务复核。';
}

// Some two-character technical terms are split into two single Han
// characters by ICU. Require the literal, contiguous term in BOTH texts.
// Only the controlled, unedited observations can receive this signal.
// The general reminder appended to every method is not a task-specific cue.
const terms = [
  '表头','列名','空值','单位','小数','文件绑定','上游输出','文件类型','输入超限','预算','参数类型','超时','时限',
  '原文','定位','引用','图表','数值类型','输入版本','产物','用量','中间结果',
];
export function outcomeCues(src: Outcome, content: string, q: string) {
  if (statement(src) !== content) return;
  const text = src.result === 'failed' ? failures.get(src.reason) : methods.get(src.method);
  if (text) return { text, terms: terms.filter(term => text.includes(term) && q.includes(term)) };
}
