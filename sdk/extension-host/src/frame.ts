import { frontendLimits, type Context } from '@ferae/client/platform';
import { cssToken } from './theme.js';
import renderer from './renderer.js?raw';
import css from './renderer.css?raw';
import prelude from './worker.js?raw';

const frameSource = () => {
  const nonce = crypto.randomUUID();
  // A blob worker inherits this frame's CSP. Even an allow-scripts-only
  // document could navigate itself, so the package never runs in a document.
  const csp = [
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "connect-src 'none'",
    "frame-src 'none'", "worker-src blob:", "img-src blob:",
    `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
    <style nonce="${nonce}">${css}</style><main></main><script nonce="${nonce}">
    const limits = ${JSON.stringify(frontendLimits)};
    ${renderer}</script>`;
};

export type Capabilities = Pick<Context, 'canWrite' | 'tools' | 'inputs' | 'outputs'>;

function hostContext(frame: HTMLIFrameElement, capabilities: Capabilities) {
  const html = document.documentElement;
  const dark = (html.dataset.theme ?? html.dataset.mantineColorScheme) === 'dark';
  const colors = dark ? {
    paper: cssToken('--ferae-ink'), ink: cssToken('--ferae-paper'), secondary: cssToken('--ferae-line'),
    line: cssToken('--ferae-line-strong'),
  } : {
    paper: cssToken('--ferae-paper'), ink: cssToken('--ferae-ink'), secondary: cssToken('--ferae-ink-secondary'),
    line: cssToken('--ferae-line'),
  };
  const value: Context = {
    ...capabilities, protocol: 1, width: frame.clientWidth,
    theme: dark ? 'dark' : 'light', locale: html.lang || navigator.language || 'zh-CN',
  };
  return {
    type: 'context', value,
    tokens: { ...colors, sans: cssToken('--ferae-font-sans'), mono: cssToken('--ferae-font-mono'), serif: cssToken('--ferae-font-serif') },
  };
}

type Reply = { type: 'reply'; id: number; value?: unknown; error?: string; savedDraft?: boolean };

export function mount(
  frame: HTMLIFrameElement, source: string, capabilities: Capabilities,
  call: (data: unknown, reply: (value: Reply) => void) => void, failed: () => void,
  dirty?: (value: boolean) => void,
) {
  // The host owns the opaque sandbox, regardless of the framework's defaults.
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  const { port1, port2 } = new MessageChannel();
  let closed = false;
  let previous = '';
  function context() {
    const message = hostContext(frame, capabilities);
    const serialized = JSON.stringify(message);
    if (!closed && serialized !== previous) {
      previous = serialized;
      port1.postMessage(message);
    }
  }
  const resize = new ResizeObserver(context);
  const appearance = new MutationObserver(context);
  const timeout = window.setTimeout(failed, 10000);
  port1.onmessageerror = failed;
  port1.onmessage = ({ data }) => {
    if (closed) return;
    if (data.type === 'ready') {
      clearTimeout(timeout);
      resize.observe(frame);
      appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['lang', 'data-theme', 'data-mantine-color-scheme'] });
      context();
    } else if (data.type === 'size' && Number.isFinite(data.height)) {
      frame.style.height = `${Math.max(120, Math.min(840, data.height))}px`;
    } else if (data.type === 'dirty' && typeof data.value === 'boolean') {
      dirty?.(data.value);
    } else if (data.type === 'call') {
      call(data, value => { if (!closed) port1.postMessage(value); });
    } else failed();
  };
  frame.onload = () => {
    if (closed) return;
    // The opaque frame has no serializable origin. Only the specific frame is
    // sent one port. Bootstrap content contains no package bytes or credentials.
    frame.onload = failed;
    frame.contentWindow!.postMessage({ type: 'ferae:mount:1', script: prelude + '\n;\n' + source }, '*', [port2]);
  };
  frame.srcdoc = frameSource();
  return () => {
    closed = true;
    clearTimeout(timeout);
    resize.disconnect();
    appearance.disconnect();
    frame.onload = null;
    port1.postMessage({ type: 'stop' });
    port1.close();
    port2.close();
    frame.removeAttribute('srcdoc');
  };
}
