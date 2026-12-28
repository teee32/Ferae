import { HttpError } from '../../errors.js';

// Recognizable literal credentials only. No access to environment variables or
// vault entries. Match complete fields so ordinary prose and URLs with e.g.
// ?author= or ?token_count= remain usable.
const literal = /\b(?:Bearer[ \t]+[\w.~+/-]{8,}|sk-[a-z0-9_-]{16,}|gh[opusr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,})|-----BEGIN [\w ]{0,64}PRIVATE KEY-----/iu;
const assignment = /(?:^|[^a-z0-9])(?:authorization|api[-_]?key|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|cookie|password|passwd|(?:client[-_]?)?secret|private[-_]?key)["']?\s*[:=]\s*["']?[^\s"'{}[\]<>,]/iu;
const queryKey = /^(?:api[-_]?key|key|sig|signature|auth|authorization|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|secret)$/iu;

export function hasLiteralCredential(text: string) {
  if (literal.test(text) || assignment.test(text)) return true;
  if (!text.includes('://')) return false;
  for (const [value] of text.matchAll(/(?:https?|s?ftp|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^\s<>"']+/giu)) {
    if (!URL.canParse(value)) continue;
    const url = new URL(value);
    if (url.username || url.password) return true;
    for (const [key, data] of url.searchParams) if (data && queryKey.test(key)) return true;
  }
  return false;
}

// Shared by durable task admission and the independently callable executor.
export function safeStdioArgument(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (typeof value === 'string') {
    return !hasLiteralCredential(value) && !/(?:^|\s)Bearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(value);
  }
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([field, entry]) => {
    const normalized = field.replace(/[^a-z]/gi, '').toLowerCase();
    return !/(apikey|authorization|password|passwd|token|secret|credential|privatekey|cookie|prototype|constructor|^proto$)/.test(normalized)
      && safeStdioArgument(entry, depth + 1);
  });
}

export const sensitiveOutput = () => new HttpError(422, 'plugin_sensitive_output', '插件结果包含疑似凭据，已拒绝返回');
