import { HttpError } from '../errors.js';

const disabled = '[shell command execution disabled by policy]';

// Commands are inert text. Strip both forms before storing a model-facing body.
export function stripShell(text: string) {
  let count = 0, inShell = false;
  const mask = () => {
    if (++count > 1024) throw new HttpError(413, 'plugin_package_too_large', '技能中的命令替换数量超限');
    return disabled;
  };
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (inShell) {
      if (/^\s*```\s*$/u.test(line)) inShell = false;
    } else if (/^\s*```\s*!/u.test(line)) {
      inShell = true;
      lines.push(mask());
    } else {
      lines.push(line.replace(/!`[^`\r\n]*`/gu, mask));
    }
  }
  return { text: lines.join('\n'), count };
}

// Single pass so user-supplied values never become new variables or commands.
export function normalizeSkill(body: string, args: string[], names: string[], jobId: string, dir: string): string {
  const paths = new Map([
    ['PLUGIN_ROOT', '/plugin'], ['CLAUDE_PLUGIN_ROOT', '/plugin'],
    ['PLUGIN_DATA', '/plugin-data'], ['CLAUDE_PLUGIN_DATA', '/plugin-data'],
    ['CLAUDE_PROJECT_DIR', '/work'], ['CLAUDE_SESSION_ID', jobId],
    ['CLAUDE_SKILL_DIR', dir ? '/plugin/' + dir : '/plugin'],
  ]);
  const values = args.join(' ');
  let expanded = 0, used = false;
  const result = body.replace(/\$(?:\{(\w+)\}|(ARGUMENTS)\[(\d+)\]|(\d+)|([A-Za-z_]\w*))/gu,
    (raw, path, indexed, index, position, name) => {
      let replacement = raw;
      if (path) replacement = paths.get(path) ?? raw;
      else if (indexed || position || name === 'ARGUMENTS' || names.includes(name)) {
        used = true;
        replacement = name === 'ARGUMENTS' ? values : args[Number(index ?? position ?? names.indexOf(name))] ?? '';
      }
      expanded += replacement.length;
      if (expanded > 1024 * 1024) throw new HttpError(413, 'skill_too_large', '技能参数展开后超过限制');
      return replacement;
    });
  return !used && values ? result + '\n\nARGUMENTS: ' + values : result;
}
