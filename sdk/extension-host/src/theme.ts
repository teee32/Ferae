// Preserve the original palette and font stacks when the embedding app has
// not supplied a matching CSS custom property on its document root.
const defaults = {
  "--ferae-paper": "#faf9f5",
  "--ferae-ink": "#1f1e1d",
  "--ferae-ink-secondary": "#5e5d59",
  "--ferae-line": "#d1cfc5",
  "--ferae-line-strong": "#817f76",
  "--ferae-font-sans": "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif",
  "--ferae-font-mono": "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, \"Liberation Mono\", \"Courier New\", monospace",
  "--ferae-font-serif": "\"Newsreader Variable\", \"Noto Serif SC Variable\", Georgia, \"Songti SC\", \"Noto Serif CJK SC\", \"Source Han Serif SC\", \"PingFang SC\", \"Microsoft YaHei\", serif"
} as const;

export function cssToken(name: keyof typeof defaults) {
  const style = getComputedStyle(document.documentElement);
  return style.getPropertyValue(name).trim()
    || style.getPropertyValue(name.replace('--ferae-', '--vr-')).trim()
    || defaults[name];
}
