// Preserve the original palette and font stacks when the embedding app has
// not supplied a matching CSS custom property on its document root.
const defaults = {
  "--vr-paper": "#faf9f5",
  "--vr-ink": "#1f1e1d",
  "--vr-ink-secondary": "#5e5d59",
  "--vr-line": "#d1cfc5",
  "--vr-line-strong": "#817f76",
  "--vr-font-sans": "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", \"Noto Sans SC\", sans-serif",
  "--vr-font-mono": "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, \"Liberation Mono\", \"Courier New\", monospace",
  "--vr-font-serif": "\"Newsreader Variable\", \"Noto Serif SC Variable\", Georgia, \"Songti SC\", \"Noto Serif CJK SC\", \"Source Han Serif SC\", \"PingFang SC\", \"Microsoft YaHei\", serif"
} as const;

export function cssToken(name: keyof typeof defaults) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || defaults[name];
}
