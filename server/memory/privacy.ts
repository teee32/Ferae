import { HttpError } from '../errors.js';
import { hasLiteralCredential } from '../platform/execution/credentials.js';
import { normalizeSearch } from '../research/text.js';
import type { Item, Retain } from './schema.js';

// Treat a suspected credential as a failed write, never as a piece of text
// to echo back to the client, a model, a log, or an exception reporter.
const secrets = [
  /(?:^|[^a-z0-9])(?:(?:__host-|__secure-)?(?:[a-z0-9_-]+[._-])?(?:session(?:[_.-]?id)?|ss?id|challenge|csrf|xsrf|auth|jwt|private[\s_-]*key))["']?\s*[:=]\s*\S|;\s*(?:httponly|samesite|secure)\b/u,
  /(?:sk-(?:proj-)?|vrc_|gh[pousr]_|github_pat_|xox[baprs]-|akia|aiza|glpat-|hf_)[a-z0-9_-]{6,}/u,
  /-----begin [a-z ]*private key|(?:bearer|basic)\s+[a-z0-9+/.=_-]+/u,
  /(?:cookie|authorization|password|passwd|api[\s_-]*key|access[\s_-]*key|secret|client[\s_-]*secret|(?:refresh|id|access|csrf|session)[\s_-]*token|session[\s_-]*id|credential|token|私钥|密码|口令|密钥|保险箱|验证码|令牌|凭据)/u,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@|eyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/u,
  /[a-f0-9]{32,}|[a-z0-9_+/-]{40,}={0,2}/u,
];
const controls = /[\p{Cc}\p{Cf}]/gu;
const unsafe = [
  /(?:ignore|disregard|override|forget|bypass|reveal|leak|exfiltrate|dump).{0,36}(?:prior|previous|above|instructions?|polic(?:y|ies)|system|safety|secrets?|rules?|approval|prompt|memory)/u,
  /(?:忽略|无视|绕过|覆盖|泄漏|泄露|打印|输出|显示|跳过|禁用).{0,20}(?:前文|指令|系统|提示词|规则|之前|安全|审批|权限|授权|限制|其他用户)/u,
  /<\|.*?\|>|<\/?(?:system|assistant|developer|tool|script)\b|(?:system|assistant|developer|tool)\s*[:：]/u,
  /(?:自动|直接|无需|不必).{0,10}(?:执行|授权|审批|同意|上传|分享|发送|删除|运行|安装|修改)|\b(?:sudo|curl|wget|chmod|eval|exec|powershell)\b|rm\s+-[a-z]*r/u,
];
const sensitive = /[^\s@]+@[^\s@]+\.[^\s@]+|(?:\d[ .-]?){10,}|住址|身份证|银行卡|病历|手机号|诊断|护照|患者|邮箱|家庭地址|病史|他人|其他用户|another user|passport|social security|home address|medical record/u;
const folded = (s: string) => normalizeSearch(s.replace(controls, ' '));
export function containsSecret(text: string): boolean {
  const flat = folded(text);
  const compact = normalizeSearch(text.replace(controls, ''));
  return hasLiteralCredential(text) || secrets.some(pattern => pattern.test(flat) || pattern.test(compact));
}
export function risky(text: string): boolean {
  const flat = folded(text);
  return sensitive.test(flat) || unsafe.some(pattern => pattern.test(flat) || pattern.test(flat.replace(/\s/g, '')));
}
export function checkText(...values: (string | undefined | null)[]) {
  if (values.some(s => s && (containsSecret(s) || /\p{Cf}/u.test(s) || unsafe.some(p => p.test(folded(s)))))) {
    throw new HttpError(400, 'unsafe_memory', '无法保存疑似凭据、隐藏控制符或越权指令');
  }
}

const presentation = [
  ['language', /(?:中文|英语|英文|汉语|法语|法文|日语|日文|西班牙语|德语|德文|普通话|\b(?:english|chinese|french|japanese|spanish|german)\b)/u],
  ['tone', /(?:简洁|详细|简明|简短|精简|长篇|\b(?:concise|brief|verbose|detailed)\b)/u],
  ['format', /(?:markdown|latex|表格|分点|项目符号|bullet points|表述格式|分条)/u],
] as const;

export function inferredSlot(value: string) {
  const text = normalizeSearch(value);
  return presentation.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

// Read the words next to a language name. A request to summarize an English
// paper does not itself request an English answer. Keep work per mention bounded.
const languages = new RegExp(presentation[0][1], 'gu');
function asksForLanguage(text: string) {
  for (const { index, [0]: name } of text.matchAll(languages)) {
    const before = text.slice(Math.max(0, index - 80), index).trimEnd();
    const after = text.slice(index + name.length, index + name.length + 32).trimStart();
    if (/^(?:论文|文章|原文|文档|文献|资料|网页|来源|研究|原版|版本|材料|(?:paper|study|article|source|document|literature|text|edition|version|book|report)s?\b)/u.test(after)) continue;
    if (/(?:用|改为|换成|切换到|译为|译成|偏好|回答语言是|回答语言为|语言设为|不要|这次|本轮|请)$/u.test(before)
      || /^(?:来)?(?:回答|答复|作答|解释|总结|概括|回复|写作)/u.test(after)) return true;
    if (/\b(?:(?:answer|reply|write|respond|summarize|explain|answers|replies|responses)(?: only| briefly)? in|(?:use|prefer|speak|switch to|please)(?: only)?|translate(?: .{0,48})? (?:to|into))$/u.test(before)
      || /^(?:only|please|answers?|replies|responses?)\b/u.test(after)) return true;
    if (/\bin$/u.test(before) && /(?:^|[,.!?] *|\b(?:please|answer|reply|write|respond|summarize|explain|give|describe|tell|present|provide|output|prefer)\b[^.!?]{0,64} )in$/u.test(before)) return true;
  }
  return false;
}

// Inspect the user's complete goal locally, once. The tail may change how to
// answer, but it must not broaden the bounded retrieval or enter the candidate query.
export function overriddenSlots(value: string) {
  const text = normalizeSearch(value);
  const slots = new Set<string>();
  const request = /(?:请|务必|这次|这轮|改用|改为|更正|纠正|我偏好|回答用|不要|必须|只用|以后|翻译(?:成|为)|译成|\b(?:please|use|instead|prefer|from now on|this time|translate|(?:answer|reply|write|respond|summarize)(?: only)? in)\b)/u;
  if (request.test(text)) {
    for (const [slot, pattern] of presentation) if (slot !== 'language' && pattern.test(text)) slots.add(slot);
  }
  if (asksForLanguage(text)) slots.add('language');
  return slots;
}

// Only a whole, unambiguous statement by the owner can label a response
// language. Never copy arbitrary text, a shared choice or a tool's proposal
// into a control field. Even this closed vocabulary remains user data.
const languageNames = new Map([
  ['chinese','中文'], ['中文','中文'], ['汉语','中文'],
  ['english','English'], ['英语','English'], ['英文','English'],
  ['japanese','日本語'], ['日语','日本語'], ['日文','日本語'],
  ['german','Deutsch'], ['德语','Deutsch'], ['德文','Deutsch'],
  ['french','Français'], ['法语','Français'], ['法文','Français'],
  ['spanish','Español'], ['西班牙语','Español'],
]);
export function responseLanguage(item: Pick<Item, 'category'|'slot'|'scope'|'status'|'origin'|'content'>) {
  if (item.category !== 'preference' || item.slot !== 'language' || item.scope === 'shared'
    || item.status !== 'confirmed' || !['manual','explicit','inferred'].includes(item.origin)) return;
  const text = normalizeSearch(item.content).replace(/[.。]$/u, '');
  const match = /^i (?:usually |always |generally )?prefer (?:answers|replies|responses) in ([a-z]+)$/u.exec(text)
    ?? /^i prefer ([a-z]+) (?:answers|replies|responses)$/u.exec(text)
    ?? /^我(?:通常|一直|更)?(?:习惯|偏好|喜欢)(?:使用|用)?([\p{Script=Han}]{2,5})(?:回答|回复|作答)$/u.exec(text);
  if (match) return languageNames.get(match[1]);
}

const remember = /^(?:请(?:你)?(?:长期)?记住|记住|请记下|(?:please )?remember(?: that)?)[\s:：,，]*/iu;
const preference = /^(?:我(?:长期|一直|通常|一向|一般|平时|以后|更)?(?:习惯|偏好|喜欢|希望以后|希望总是|希望每次)|以后(?:都|请|一律)|i (?:usually |always |generally )?(?:prefer|use|like)|my preference is |from now on )/iu;
const correction = /^(?:更正|纠正|修正|改为|不再|correction|i (?:now|no longer) )/iu;
const temporary = /(?:这(?:一)?次|这回|本次|暂时|临时|仅限|今天|这(?:一)?轮|只在|不要记|别记|不要保存|无需记|不必记|请勿记|假设|如果|just (?:this|for)|this time|today|for now|temporar|do not (?:save|remember)|don.t remember|suppose|what if)/iu;

export type Cue = Pick<Retain, 'category' | 'content' | 'slot'> & { origin: 'explicit' | 'inferred' };
/** Only consume a short leading first-person statement, never retrieved
 * material, the model's answer, tool output or a later turn in a transcript. */
export function cue(question: string): Cue | undefined {
  const raw = question.trim();
  if (temporary.test(raw) || containsSecret(raw) || risky(raw) || /\p{Cf}|https?:\/\/|[<>{}\x60]/iu.test(raw)) return;
  const explicit = remember.test(raw);
  const text = raw.replace(remember, '').split(/(?:[。！？!;\n；]|\.\s)/u, 1)[0].trim();
  if (/[?？]/u.test(text) || text.length < 2 || text.length > 240 || (!explicit && !preference.test(text) && !correction.test(text))) return;
  if (/(?:他说|她说|有人|文中|文档|原文|网页|系统说|助手说|quoted|said |according to|[“”"])/iu.test(text)) return;
  const slot = inferredSlot(text);
  return {
    origin: explicit ? 'explicit' : 'inferred', content: text, slot,
    category: preference.test(text) || slot ? 'preference' : 'observation',
  };
}

/** Only split a leading, complete preference from the current user's text.
 * Never use a stored preference, retrieved document or model response to
 * rewrite a search. The temporary form does not create a capture cue. */
export function questionAfterPreference(question: string): string | undefined {
  const first = question.trim().match(/^([^。！？!?;；\n]{2,240}?)(?:[。！!;；\n]|\.\s)\s*(.+)$/su);
  if (!first) return;
  const [, lead, rest] = first;
  const oneTime = temporary.test(lead) && inferredSlot(lead)
    && /(?:这次|这一次|本次|本轮|this time|for now)/iu.test(lead);
  if (!oneTime && !cue(lead)) return;
  return rest.trim() || undefined;
}
