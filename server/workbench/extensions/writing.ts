import { isUtf8 } from 'node:buffer';
import { z } from 'zod';
import { Fault } from '../environment.js';
import { tool, sequence, type Context, type Extension } from '../sdk.js';

const chapter = 'chapter.md',
  cast = 'characters.md';
const proposal = (data: string) => ({ name: chapter, media: 'text/markdown', data, proposal: true });
function validateText(data: Buffer) {
  if (!isUtf8(data)) throw new Fault('invalid_utf8');
}
function text(ctx: Context, name: string) {
  const value = ctx.read(name).toString();
  if (!value.trim()) throw new Fault('empty_manuscript');
  return value;
}
function setting(ctx: Context) {
  return ctx.inputs.some((file) => file.name === cast) ? text(ctx, cast) : '';
}
// Some providers echo the whole prompt or loop on a line. Never publish
// these as new prose, and never rewrite the pinned manuscript to compensate.
function checkContinuation(generated: string, body: string) {
  const suffix = generated.trim();
  const lines = suffix
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Map<string, number>();
  for (const line of lines) {
    if (/^(?:作者要求|人物卡|正文|已保存的章节|写作任务)[:：]/u.test(line))
      throw new Fault('invalid_continuation');
    const count = (seen.get(line) ?? 0) + 1;
    if (line.length >= 6 && count >= 3) throw new Fault('invalid_continuation');
    seen.set(line, count);
  }
  const normalized = (s: string) => s.replace(/[\s“”‘’"']/gu, '');
  const last = normalized(body.trim().split(/\n/).at(-1)!);
  const next = normalized(suffix);
  const manuscript = normalized(body);
  if (
    !next ||
    next === manuscript ||
    (manuscript.length >= 8 && next.includes(manuscript)) ||
    (last.length >= 8 && next.includes(last))
  )
    throw new Fault('invalid_continuation');
  return suffix;
}
const draft = tool({
  name: 'draft_chapter',
  description: '根据人物卡和目标生成章节草稿，等待作者确认',
  reads: [cast],
  writes: [chapter],
  schema: z.strictObject({}),
  async run(ctx) {
    const prose = await ctx.generate(
      `写一章短篇小说。只给出 Markdown 正文。\n人物卡：${text(ctx, cast)}\n作者要求：${ctx.goal}`,
    );
    return { summary: '请审阅草稿', validation: 'human', files: [proposal(prose)] };
  },
});

function endings(useModel: boolean) {
  return tool({
    name: useModel ? 'suggest_endings' : 'outline_endings',
    description: useModel
      ? '读取已保存章节与可选人物卡，追加两个可选结尾'
      : '离线写作练习：用末句生成两种固定结构的收尾样稿',
    reads: [chapter, cast],
    writes: [chapter],
    schema: z.strictObject({}),
    async run(ctx) {
      const body = text(ctx, chapter);
      const last = body.trim().split(/\n/).at(-1)!.slice(-80);
      const prefix = body + (body.endsWith('\n') ? '\n' : '\n\n');
      const endings: string[] = [];
      if (useModel) {
        const castText = setting(ctx);
        for (const style of [
          '只写一个动作：把人物卡或正文中的一件具体物品交到对方手里。用物品的细节收尾。',
          '只写一个悬念：用一句意料之外的新对白提出一个问题。留下答案不写。',
        ]) {
          const prompt = [
            '已保存的章节：',
            body,
            ...(castText ? ['人物卡：', castText] : []),
            '作者要求：' + ctx.goal,
            '写作任务：从章节末尾继续，写一个简短的结尾。' + style,
            '只写人物的动作、对白，禁写心理或感受。不要复述原文。只给新增的40字正文。',
          ].join('\n');
          endings.push(checkContinuation(await ctx.generate(prompt), body));
        }
      } else {
        endings.push(
          `多年后，信纸上只剩下这一行字：${last}\n\n我把信折好，放回原处。这一次，我没有锁门。`,
          `录音里又响起那句话：${last}\n\n我按下暂停。隔壁的声音却没有停。`,
        );
      }
      if (endings[0].trim() === endings[1].trim()) throw new Fault('duplicate_endings');
      return {
        summary: useModel ? '已在原文后追加两种结尾，请选择或全部拒绝' : '两份离线结构样稿，未调用模型',
        validation: 'human',
        files: endings.map((value) => proposal(prefix + value.trim() + '\n')),
      };
    },
  });
}
export const writing: Extension = {
  id: 'writing',
  version: '2',
  formats: { 'chapter.md': 'text/markdown', 'characters.md': 'text/markdown' },
  validators: { [chapter]: validateText, [cast]: validateText },
  tools: [draft, endings(true), endings(false)],
  templates: [
    { ...sequence('draft', '根据人物卡写一章', draft.name), needsModel: true },
    { ...sequence('endings', '保留我改过的对白，给结尾两个版本', 'suggest_endings'), needsModel: true },
    sequence('outline', '用末句试写书信和录音两个结尾', 'outline_endings'),
  ],
};
